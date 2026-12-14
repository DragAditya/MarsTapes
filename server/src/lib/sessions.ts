import { randomBytes, createHash } from 'node:crypto';
import type { Response } from 'express';
import { pool, type Db } from '../db.js';
import { config } from '../config.js';

// "__Host-" prefix: browser only accepts it over HTTPS, with Path=/ and no Domain.
export const COOKIE_NAME = config.isProd ? '__Host-mt_session' : 'mt_session';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(db: Db, userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + config.SESSION_DAYS * 86_400_000);
  await db.query(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(token), expiresAt],
  );
  // Housekeeping: drop this user's expired sessions.
  await db.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at < now()', [userId]);
  return { token, expiresAt };
}

export function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: 'strict',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: config.isProd, sameSite: 'strict', path: '/' });
}

export interface SessionUser { userId: string; email: string; sessionId: string; renewedUntil?: Date }

/** Looks up a session token. Enforces absolute and idle expiry, and touches last_seen. */
export async function resolveSession(token: string): Promise<SessionUser | null> {
  const idleMs = config.SESSION_IDLE_DAYS * 86_400_000;
  const { rows } = await pool.query(
    `SELECT s.id, s.user_id, s.last_seen_at, u.email
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()
        AND s.created_at >= u.password_changed_at`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > idleMs) {
    await pool.query('DELETE FROM sessions WHERE id = $1', [row.id]);
    return null;
  }
  // Sliding expiry: at most once a day, push the end date forward again, so a
  // device that's used regularly never has to sign in again.
  if (Date.now() - new Date(row.last_seen_at).getTime() > 86_400_000) {
    const renewedUntil = new Date(Date.now() + config.SESSION_DAYS * 86_400_000);
    await pool.query('UPDATE sessions SET last_seen_at = now(), expires_at = $2 WHERE id = $1', [row.id, renewedUntil]);
    return { userId: row.user_id, email: row.email, sessionId: row.id, renewedUntil };
  }
  return { userId: row.user_id, email: row.email, sessionId: row.id };
}

import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { h, HttpError, requireAuth } from '../middleware.js';
import { burnPasswordCheck, hashPassword, verifyPassword, PASSWORD_RULES } from '../lib/password.js';
import { clearSessionCookie, createSession, setSessionCookie, COOKIE_NAME, hashToken } from '../lib/sessions.js';
import { log } from '../lib/log.js';

export const authRouter = Router();

// Per-IP limit on login attempts. The per-account lockout below is the second layer.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Try again in 15 minutes.' },
  handler: (req, res, _next, options) => {
    log.security('login_rate_limited', { ip: req.ip });
    res.status(options.statusCode).json(options.message);
  },
});

const passwordChangeLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Try again later.' },
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(PASSWORD_RULES.max),
}).strict();

// Same message for "no such email" and "wrong password", so emails can't be probed.
const BAD_LOGIN = 'Email or password is incorrect.';
const MAX_FAILS_BEFORE_LOCK = 5;

/** 5 fails → 1 min, then doubles each further fail, capped at 1 hour. */
function lockDurationMs(fails: number): number {
  if (fails < MAX_FAILS_BEFORE_LOCK) return 0;
  return Math.min(60_000 * 2 ** (fails - MAX_FAILS_BEFORE_LOCK), 60 * 60_000);
}

authRouter.post('/login', loginLimiter, h(async (req, res) => {
  const { email, password } = loginSchema.parse(req.body);

  const { rows } = await pool.query(
    'SELECT id, email, password_hash, failed_logins, locked_until FROM users WHERE lower(email) = $1',
    [email],
  );
  const user = rows[0];

  if (!user) {
    await burnPasswordCheck(password);
    log.security('login_failed', { reason: 'unknown_email', ip: req.ip });
    throw new HttpError(401, BAD_LOGIN);
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    // Still spend the hashing time so a locked account looks like any other failure.
    await burnPasswordCheck(password);
    log.security('login_blocked_locked', { userId: user.id, ip: req.ip });
    throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    // Increment atomically so parallel guesses can't dodge the lockout.
    const upd = await pool.query(
      'UPDATE users SET failed_logins = failed_logins + 1 WHERE id = $1 RETURNING failed_logins',
      [user.id],
    );
    const fails: number = upd.rows[0].failed_logins;
    const lockMs = lockDurationMs(fails);
    if (lockMs) {
      await pool.query('UPDATE users SET locked_until = $2 WHERE id = $1', [user.id, new Date(Date.now() + lockMs)]);
    }
    log.security('login_failed', { reason: 'bad_password', userId: user.id, fails, ip: req.ip });
    throw new HttpError(401, BAD_LOGIN);
  }

  const session = await withTx(async db => {
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);
    return createSession(db, user.id);
  });
  setSessionCookie(res, session.token, session.expiresAt);
  log.info('login_ok', { userId: user.id, ip: req.ip });
  res.json({ user: { email: user.email } });
}));

authRouter.post('/logout', h(async (req, res) => {
  const token = req.cookies?.[COOKIE_NAME];
  if (typeof token === 'string' && token.length <= 100) {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  }
  clearSessionCookie(res);
  res.status(204).end();
}));

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: { email: req.user!.email } });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_RULES.max),
  newPassword: z.string().min(PASSWORD_RULES.min, `must be at least ${PASSWORD_RULES.min} characters`).max(PASSWORD_RULES.max),
}).strict();

authRouter.post('/password', passwordChangeLimiter, requireAuth, h(async (req, res) => {
  const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
  const userId = req.user!.userId;
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows[0] || !(await verifyPassword(currentPassword, rows[0].password_hash))) {
    log.security('password_change_failed', { userId, ip: req.ip });
    throw new HttpError(400, 'Current password is incorrect.');
  }
  const newHash = await hashPassword(newPassword);
  const session = await withTx(async db => {
    await db.query(
      'UPDATE users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1',
      [userId, newHash],
    );
    // Sign out every device, then give this browser a fresh session.
    await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    return createSession(db, userId);
  });
  setSessionCookie(res, session.token, session.expiresAt);
  log.security('password_changed', { userId, ip: req.ip });
  res.json({ ok: true });
}));

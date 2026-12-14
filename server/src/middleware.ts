import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { config } from './config.js';
import { COOKIE_NAME, resolveSession, setSessionCookie, type SessionUser } from './lib/sessions.js';
import { log } from './lib/log.js';

declare module 'express-serve-static-core' {
  interface Request { user?: SessionUser }
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error') { super(message); }
}

/** Express 5 forwards rejected promises, this just keeps handlers typed. */
export const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res).catch(next); };

export const requireAuth: RequestHandler = (req, res, next) => {
  const token = req.cookies?.[COOKIE_NAME];
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) {
    res.status(401).json({ error: 'Please sign in.' });
    return;
  }
  resolveSession(token).then(user => {
    if (!user) { res.status(401).json({ error: 'Your session has ended. Please sign in again.' }); return; }
    req.user = user;
    // Keep the browser's cookie in step with the renewed session.
    if (user.renewedUntil) setSessionCookie(res, token, user.renewedUntil);
    next();
  }).catch(next);
};

/**
 * CSRF guard for anything that changes data. Cookies are SameSite=Strict already;
 * on top of that we require a custom header (which a cross-site form can't send
 * and which forces a CORS preflight we never approve) and a matching Origin.
 */
export const csrfGuard: RequestHandler = (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (req.get('x-requested-with') !== 'marstapes' || (origin && origin !== config.appOrigin)) {
    log.security('csrf_blocked', { path: req.path, origin: origin ?? null, ip: req.ip });
    res.status(403).json({ error: 'Request blocked.' });
    return;
  }
  next();
};

/** In production behind a proxy, bounce plain HTTP to HTTPS. */
export const forceHttps: RequestHandler = (req, res, next) => {
  // The host's internal health check talks plain HTTP inside its network.
  if (req.path === '/api/health') return next();
  if (config.isProd && !req.secure) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.redirect(308, `https://${new URL(config.appOrigin).host}${req.originalUrl}`);
    } else {
      res.status(400).json({ error: 'HTTPS required.' });
    }
    return;
  }
  next();
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    const first = err.issues[0];
    res.status(400).json({ error: `${first.path.join('.') || 'input'}: ${first.message}` });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const e = err as { type?: string; status?: number; code?: string };
  if (e?.type === 'entity.too.large') { res.status(413).json({ error: 'Request too large.' }); return; }
  if (e?.type === 'entity.parse.failed') { res.status(400).json({ error: 'Invalid JSON.' }); return; }
  // Postgres unique violation
  if (e?.code === '23505') { res.status(409).json({ error: 'That already exists.', code: 'conflict' }); return; }
  log.error('unhandled_error', { path: req.path, method: req.method, message: (err as Error)?.message ?? String(err) });
  res.status(500).json({ error: 'Something went wrong on the server.' });
}

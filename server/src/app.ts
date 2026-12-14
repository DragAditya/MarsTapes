import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { config } from './config.js';
import { pool } from './db.js';
import { authRouter } from './routes/auth.js';
import { receiptsRouter } from './routes/receipts.js';
import { backupsRouter } from './routes/backups.js';
import { markDirty } from './backup/service.js';
import { csrfGuard, errorHandler, forceHttps, requireAuth } from './middleware.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY);

  app.use(forceHttps);
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // The app sets inline style attributes (theme colour), so inline styles stay allowed.
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(config.isProd ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    strictTransportSecurity: config.isProd ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }));

  // No CORS middleware on purpose: the API is same-origin only, so browsers
  // refuse cross-site reads, and the CSRF guard refuses cross-site writes.

  const api = express.Router();
  api.use(rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many requests. Slow down a little.' },
  }));
  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.use(cookieParser());
  // The bulk import gets a bigger body limit; everything else is small.
  api.use('/receipts/import', express.json({ limit: '5mb' }));
  api.use(express.json({ limit: '200kb' }));
  api.use(csrfGuard);

  // Liveness for the host's health checks. Deliberately doesn't touch the
  // database, so frequent pings don't keep a scale-to-zero database awake.
  api.get('/health', (_req, res) => { res.json({ ok: true }); });
  // Full check including the database, for when you want to know.
  api.get('/health/db', async (_req, res) => {
    try { await pool.query('SELECT 1'); res.json({ ok: true }); }
    catch { res.status(503).json({ ok: false }); }
  });
  api.use('/auth', authRouter);
  // Any successful change to receipts/payments schedules an off-site backup.
  api.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.path.startsWith('/auth') && !req.path.startsWith('/backups')) {
      res.on('finish', () => { if (res.statusCode < 400) markDirty(); });
    }
    next();
  });
  api.use(requireAuth, receiptsRouter);
  api.use(requireAuth, backupsRouter);
  api.use((_req, res) => { res.status(404).json({ error: 'Not found.' }); });
  api.use(errorHandler);

  app.use('/api', api);

  // Serve the built web app from the same origin (no CORS, strict cookies work).
  if (config.STATIC_DIR) {
    const dir = path.resolve(config.STATIC_DIR);
    const index = path.join(dir, 'index.html');
    if (!fs.existsSync(index)) throw new Error(`STATIC_DIR has no index.html: ${dir}`);
    app.use(express.static(dir, { index: false, dotfiles: 'deny', maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(index); });
  }

  app.use(errorHandler);
  return app;
}

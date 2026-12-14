import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { h, HttpError } from '../middleware.js';
import { backupStatus, backupsEnabled, runBackup } from '../backup/service.js';
import { log } from '../lib/log.js';

export const backupsRouter = Router();

backupsRouter.get('/backups', h(async (_req, res) => {
  res.json(await backupStatus());
}));

// Manual "back up now". Limited, since each run uploads the whole database.
const manualLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 6,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Backed up several times already this hour. Try again later.' },
});

backupsRouter.post('/backups/run', manualLimiter, h(async (req, res) => {
  if (!backupsEnabled()) throw new HttpError(400, 'No backup destinations are set up on the server.');
  log.info('backup_manual', { userId: req.user!.userId });
  const result = await runBackup('manual');
  res.status(result.results.every(r => r.ok) ? 200 : 207).json({ ...result, status: await backupStatus() });
}));

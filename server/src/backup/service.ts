import { config } from '../config.js';
import { pool } from '../db.js';
import { log } from '../lib/log.js';
import { parseKey, seal } from './crypto.js';
import { createSnapshot } from './snapshot.js';
import { destinationsFromEnv } from './destinations.js';
import { backupName, type Destination } from './types.js';

/**
 * Off-site backups. The same encrypted file goes to every configured
 * destination, each one independently: if Google is down, S3 still gets it
 * (and the other way round). Failures are logged and retried.
 */

const destinations: Destination[] = destinationsFromEnv(process.env);
const key = destinations.length ? parseKey(config.BACKUP_ENCRYPTION_KEY) : null;

let dirty = false;
let debounceTimer: NodeJS.Timeout | undefined;
let retryTimer: NodeJS.Timeout | undefined;
let tickTimer: NodeJS.Timeout | undefined;
let running: Promise<RunResult> | null = null;
// Last successful upload per destination, kept in memory after the first read so the
// 15-minute check doesn't query the database (which would keep Neon awake all day).
let lastOkCache: Map<string, Date | null> | null = null;

export interface RunResult {
  name: string;
  size: number;
  results: { destination: string; ok: boolean; error?: string }[];
}

export const backupsEnabled = () => destinations.length > 0;

function shortError(err: unknown) {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/** Called after anything changes, so a backup follows shortly after. */
export function markDirty() {
  if (!backupsEnabled()) return;
  dirty = true;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { void runBackup('change'); }, config.BACKUP_AFTER_CHANGE_MINUTES * 60_000);
  debounceTimer.unref();
}

async function sendTo(dest: Destination, name: string, data: Buffer): Promise<void> {
  const { rows } = await pool.query(
    'INSERT INTO backup_runs (destination, object_name, size_bytes) VALUES ($1, $2, $3) RETURNING id',
    [dest.id, name, data.length],
  );
  const runId = rows[0].id;
  try {
    await dest.upload(name, data);
    await pool.query('UPDATE backup_runs SET finished_at = now(), ok = true WHERE id = $1', [runId]);
    lastOkCache?.set(dest.id, new Date());
  } catch (err) {
    await pool.query('UPDATE backup_runs SET finished_at = now(), ok = false, error = $2 WHERE id = $1', [runId, shortError(err)]);
    throw err;
  }
  // Retention runs only after a successful upload, and never touches the file just written.
  if (config.BACKUP_KEEP > 0) {
    try {
      const all = await dest.list();
      for (const old of all.filter(b => b.name !== name).slice(Math.max(0, config.BACKUP_KEEP - 1))) {
        await dest.remove(old.id);
      }
    } catch (err) {
      log.warn('backup_prune_failed', { destination: dest.id, error: shortError(err) });
    }
  }
}

export function runBackup(reason: 'change' | 'schedule' | 'manual' | 'shutdown' | 'retry'): Promise<RunResult> {
  if (!backupsEnabled()) return Promise.reject(new Error('No backup destinations are configured.'));
  if (running) return running;
  clearTimeout(debounceTimer);
  clearTimeout(retryTimer);
  const wasDirty = dirty;
  dirty = false;

  running = (async () => {
    const snapshot = await createSnapshot(pool);
    const data = seal(Buffer.from(JSON.stringify(snapshot)), key!);
    const name = backupName();
    const settled = await Promise.allSettled(destinations.map(d => sendTo(d, name, data)));
    const results = settled.map((s, i) => ({
      destination: destinations[i].id,
      ok: s.status === 'fulfilled',
      ...(s.status === 'rejected' ? { error: shortError(s.reason) } : {}),
    }));
    for (const r of results) {
      if (r.ok) log.info('backup_ok', { destination: r.destination, reason, bytes: data.length, receipts: snapshot.counts.receipts });
      else log.error('backup_failed', { destination: r.destination, reason, error: r.error });
    }
    if (results.some(r => !r.ok)) {
      dirty = dirty || wasDirty;
      retryTimer = setTimeout(() => { void runBackup('retry'); }, 15 * 60_000);
      retryTimer.unref();
    }
    await pool.query("DELETE FROM backup_runs WHERE started_at < now() - interval '90 days'").catch(() => {});
    return { name, size: data.length, results };
  })().catch(err => {
    // Snapshot itself failed (database problem). Keep the change flag and retry.
    dirty = dirty || wasDirty;
    log.error('backup_failed', { destination: 'all', reason, error: shortError(err) });
    retryTimer = setTimeout(() => { void runBackup('retry'); }, 15 * 60_000);
    retryTimer.unref();
    throw err;
  }).finally(() => { running = null; });

  return running;
}

/** Last successful backup time per destination, oldest first. */
async function lastSuccesses(): Promise<Map<string, Date | null>> {
  const { rows } = await pool.query(
    'SELECT destination, MAX(finished_at) AS at FROM backup_runs WHERE ok GROUP BY destination',
  );
  const map = new Map<string, Date | null>(destinations.map(d => [d.id, null]));
  for (const r of rows) if (map.has(r.destination)) map.set(r.destination, r.at);
  return map;
}

async function backupIfDue() {
  if (running) return;
  const intervalMs = config.BACKUP_INTERVAL_HOURS * 3_600_000;
  lastOkCache ??= await lastSuccesses();
  const last = lastOkCache;
  const overdue = [...last.values()].some(at => !at || Date.now() - at.getTime() > intervalMs);
  if (overdue) await runBackup('schedule').catch(() => { /* logged already */ });
}

export function startBackups() {
  if (!backupsEnabled()) {
    log[config.isProd ? 'warn' : 'info']('backups_disabled', { hint: 'Set S3_* and/or GOOGLE_* variables to keep off-site copies.' });
    return;
  }
  log.info('backups_enabled', { destinations: destinations.map(d => d.id).join(','), everyHours: config.BACKUP_INTERVAL_HOURS });
  // Shortly after start (the server may have been asleep), then every 15 minutes.
  setTimeout(() => { void backupIfDue().catch(err => log.error('backup_check_failed', { error: shortError(err) })); }, 30_000).unref();
  tickTimer = setInterval(() => {
    void backupIfDue().catch(err => log.error('backup_check_failed', { error: shortError(err) }));
  }, 15 * 60_000);
  tickTimer.unref();
}

/** On shutdown: if there are changes not backed up yet, try once (bounded time). */
export async function flushBackups(timeoutMs = 20_000) {
  clearInterval(tickTimer);
  if (!backupsEnabled() || (!dirty && !running)) return;
  await Promise.race([
    (running ?? runBackup('shutdown')).catch(() => {}),
    new Promise(r => setTimeout(r, timeoutMs)),
  ]);
}

export async function backupStatus() {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (destination) destination, started_at, finished_at, ok, error
       FROM backup_runs WHERE finished_at IS NOT NULL ORDER BY destination, started_at DESC`,
  );
  const last = await lastSuccesses();
  return {
    enabled: backupsEnabled(),
    pendingChanges: dirty,
    running: !!running,
    everyHours: config.BACKUP_INTERVAL_HOURS,
    destinations: destinations.map(d => {
      const latest = rows.find(r => r.destination === d.id);
      return {
        id: d.id,
        label: d.label,
        lastSuccessAt: last.get(d.id) ?? null,
        lastAttemptAt: latest?.finished_at ?? null,
        lastAttemptOk: latest ? latest.ok : null,
        lastError: latest && !latest.ok ? latest.error : null,
      };
    }),
  };
}

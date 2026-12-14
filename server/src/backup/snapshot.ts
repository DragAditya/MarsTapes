import type pg from 'pg';

export const SNAPSHOT_FORMAT = 'marstapes-backup';
export const SNAPSHOT_VERSION = 1;

// Order matters for restore (foreign keys).
const USER_TABLES = ['receipts', 'receipt_items', 'receipt_revisions', 'payments'] as const;

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: number;
  createdAt: string;
  migrations: string[];
  users: Record<string, unknown>[];
  tables: Record<(typeof USER_TABLES)[number], Record<string, unknown>[]>;
  counts: Record<string, number>;
}

type Queryable = Pick<pg.Pool, 'connect'>;

/**
 * Reads everything worth keeping: accounts (with password hashes, never
 * sessions) and every receipt row, including soft-deleted ones and history.
 * Uses one REPEATABLE READ transaction per user so the copy is consistent.
 */
export async function createSnapshot(pool: Queryable): Promise<Snapshot> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const migrations = (await client.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map(r => r.name);
    const users = (await client.query(
      'SELECT id, email, password_hash, password_changed_at, created_at FROM users ORDER BY created_at',
    )).rows;
    const tables = Object.fromEntries(USER_TABLES.map(t => [t, [] as Record<string, unknown>[]])) as Snapshot['tables'];
    for (const u of users) {
      // RLS: each user's rows are only visible with their id set.
      await client.query("SELECT set_config('app.user_id', $1, true)", [u.id]);
      for (const t of USER_TABLES) {
        const { rows } = await client.query(`SELECT * FROM ${t} ORDER BY id`);
        tables[t].push(...rows);
      }
    }
    await client.query('COMMIT');
    const counts = Object.fromEntries([['users', users.length], ...USER_TABLES.map(t => [t, tables[t].length])]);
    return { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, createdAt: new Date().toISOString(), migrations, users, tables, counts };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function parseSnapshot(json: Buffer): Snapshot {
  const s = JSON.parse(json.toString('utf8')) as Snapshot;
  if (s?.format !== SNAPSHOT_FORMAT || typeof s.version !== 'number') throw new Error('Not a MarsTapes snapshot');
  if (s.version > SNAPSHOT_VERSION) throw new Error(`Backup is version ${s.version}; this server only knows up to ${SNAPSHOT_VERSION}. Update the server first.`);
  return s;
}

/**
 * Writes a snapshot into the database in one transaction. Must run as the
 * schema owner (it creates accounts). Refuses to touch a database that
 * already has receipts unless replace=true.
 */
export async function restoreSnapshot(client: pg.Client, snap: Snapshot, opts: { replace: boolean }) {
  await client.query('BEGIN');
  try {
    const existing = (await client.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n;
    if (existing > 0 && !opts.replace) {
      throw new Error('This database already has data. Re-run with --replace to wipe it and restore the backup.');
    }
    await client.query('TRUNCATE users, sessions, receipts, receipt_items, receipt_revisions, payments CASCADE');
    if (snap.users.length) {
      await client.query(
        `INSERT INTO users (id, email, password_hash, password_changed_at, created_at)
         SELECT id, email, password_hash, password_changed_at, created_at
           FROM jsonb_populate_recordset(NULL::users, $1::jsonb)`,
        [JSON.stringify(snap.users)],
      );
    }
    for (const u of snap.users) {
      const uid = u.id as string;
      await client.query("SELECT set_config('app.user_id', $1, true)", [uid]);
      for (const t of USER_TABLES) {
        const rows = (snap.tables[t] ?? []).filter(r => r.user_id === uid);
        if (!rows.length) continue;
        await client.query(
          `INSERT INTO ${t} SELECT * FROM jsonb_populate_recordset(NULL::${t}, $1::jsonb)`,
          [JSON.stringify(rows)],
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

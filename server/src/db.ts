import pg from 'pg';
import { config } from './config.js';

// Return NUMERIC as string so money never goes through a float by accident.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, v => v);
// Return DATE as plain 'YYYY-MM-DD' text, not a timezone-shifted JS Date.
pg.types.setTypeParser(pg.types.builtins.DATE, v => v);

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  statement_timeout: 10_000,
});

export type Db = pg.PoolClient;

/**
 * Run fn inside a transaction scoped to one user. Row Level Security policies
 * read app.user_id, so every query in here can only see that user's rows.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Transaction without a user (login/session lookups on the auth tables). */
export async function withTx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

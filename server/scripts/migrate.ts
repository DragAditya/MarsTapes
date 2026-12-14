// Applies migrations/*.sql in order, each in its own transaction, once.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) { console.error('Set DATABASE_URL (or MIGRATION_DATABASE_URL).'); process.exit(1); }

const dir = path.resolve(import.meta.dirname, '..', 'migrations');
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`applied ${file}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`failed ${file}: ${(err as Error).message}`);
      process.exitCode = 1;
      break;
    }
  }
  if (!process.exitCode) console.log('migrations up to date');

  // If APP_DB_ROLE is set, (re)apply the least-privilege grants for the role the
  // app logs in as. Same SQL as sql/app-role-grants.sql; safe to run every deploy.
  const role = process.env.APP_DB_ROLE;
  if (role && !process.exitCode) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('APP_DB_ROLE must be a plain lowercase role name');
    const grants = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'sql', 'app-role-grants.sql'), 'utf8')
      .replaceAll(':"app_role"', `"${role}"`);
    await client.query('BEGIN');
    try {
      await client.query(grants);
      await client.query('COMMIT');
      console.log(`grants applied for ${role}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`grants failed: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await client.end();
}

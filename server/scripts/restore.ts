// Restore the database from an off-site backup.
//
//   npm run restore -- --list                      show backups in every destination
//   npm run restore -- --from s3                   restore the newest backup from S3
//   npm run restore -- --from gdrive --name <file> restore a specific one from Google Drive
//   npm run restore -- --file ./backup.mtb         restore from a downloaded file
//   add --replace to wipe a database that already has data
//   add --dry-run to only download, decrypt and check the backup
//
// Needs MIGRATION_DATABASE_URL (owner role), BACKUP_ENCRYPTION_KEY, and the
// S3_* / GOOGLE_* variables of the destination you restore from.
import fs from 'node:fs';
import pg from 'pg';
import { parseKey, open } from '../src/backup/crypto.js';
import { parseSnapshot, restoreSnapshot } from '../src/backup/snapshot.js';
import { destinationsFromEnv } from '../src/backup/destinations.js';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const value = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

const destinations = destinationsFromEnv(process.env);

if (flag('list')) {
  if (!destinations.length) { console.error('No destinations configured (S3_* or GOOGLE_* variables).'); process.exit(1); }
  for (const d of destinations) {
    try {
      const items = await d.list();
      console.log(`\n${d.label} [--from ${d.id}]: ${items.length} backup(s)`);
      for (const b of items.slice(0, 20)) console.log(`  ${b.name}  ${(b.size / 1024).toFixed(1)} KB`);
    } catch (err) {
      console.log(`\n${d.label}: could not list (${(err as Error).message})`);
    }
  }
  process.exit(0);
}

let key: Buffer;
try { key = parseKey(process.env.BACKUP_ENCRYPTION_KEY); } catch (err) { console.error((err as Error).message); process.exit(1); }
let sealed: Buffer;
let source: string;

if (value('file')) {
  source = value('file')!;
  sealed = fs.readFileSync(source);
} else {
  const from = value('from');
  const dest = destinations.find(d => d.id === from);
  if (!dest) { console.error(`Pick a source: --from ${destinations.map(d => d.id).join(' | ') || '(none configured)'} or --file <path>`); process.exit(1); }
  const items = await dest.list();
  const wanted = value('name');
  const pick = wanted ? items.find(b => b.name === wanted) : items[0];
  if (!pick) { console.error(wanted ? `No backup named ${wanted} in ${dest.label}.` : `${dest.label} has no backups.`); process.exit(1); }
  source = `${dest.label}: ${pick.name}`;
  sealed = await dest.download(pick.id);
}
// (Downloads/listing errors above surface with their own message and a non-zero exit.)

let snapshot;
try {
  snapshot = parseSnapshot(open(sealed, key));
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
console.log(`Backup from ${snapshot.createdAt} (${source})`);
console.log(`  ${Object.entries(snapshot.counts).map(([t, n]) => `${t}: ${n}`).join(', ')}`);

if (flag('dry-run')) { console.log('Dry run: backup is readable and intact. Nothing was changed.'); process.exit(0); }

const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) { console.error('Set MIGRATION_DATABASE_URL (owner role).'); process.exit(1); }
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const applied = (await client.query('SELECT name FROM schema_migrations')).rows.map(r => r.name);
  const missing = snapshot.migrations.filter(m => !applied.includes(m));
  if (missing.length) throw new Error(`Run npm run migrate first (missing: ${missing.join(', ')}).`);
  await restoreSnapshot(client, snapshot, { replace: flag('replace') });
  console.log('Restored. Everyone has to sign in again.');
} catch (err) {
  console.error(`Restore failed, nothing was changed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}

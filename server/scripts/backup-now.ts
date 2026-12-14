// Runs one backup immediately and exits. Handy for a cron job or a manual check.
import { runBackup, backupsEnabled } from '../src/backup/service.js';
import { pool } from '../src/db.js';

if (!backupsEnabled()) { console.error('No backup destinations are configured.'); process.exit(1); }
try {
  const r = await runBackup('manual');
  for (const x of r.results) console.log(`${x.ok ? 'ok    ' : 'FAILED'} ${x.destination}${x.error ? `: ${x.error}` : ''}`);
  console.log(`${r.name} (${(r.size / 1024).toFixed(1)} KB)`);
  process.exitCode = r.results.every(x => x.ok) ? 0 : 1;
} finally {
  await pool.end();
}
process.exit();

// Creates the single owner account, or resets its password with --reset.
// The password is typed at a hidden prompt (never a CLI argument, so it
// doesn't end up in shell history). For automation you can pipe it on stdin.
import readline from 'node:readline';
import pg from 'pg';
import { hashPassword, PASSWORD_RULES } from '../src/lib/password.js';

const reset = process.argv.includes('--reset');
// Needs the owner role: the app role is deliberately not allowed to create accounts.
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) { console.error('Set MIGRATION_DATABASE_URL (or DATABASE_URL) first.'); process.exit(1); }

// When piped (automation), read all of stdin once and hand out lines in order.
let pipedLines: string[] | null = null;
async function readPiped(): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
}

async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    pipedLines ??= await readPiped();
    return pipedLines.shift() ?? '';
  }
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rl as any)._writeToOutput = (s: string) => { if (s.includes(question)) process.stdout.write(s); };
    }
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
  });
}

const email = (await ask('Owner email: ')).trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { console.error('That does not look like an email.'); process.exit(1); }
const password = await ask(`Password (min ${PASSWORD_RULES.min} chars): `, true);
if (password.length < PASSWORD_RULES.min || password.length > PASSWORD_RULES.max) {
  console.error(`Password must be ${PASSWORD_RULES.min}-${PASSWORD_RULES.max} characters.`); process.exit(1);
}
if (process.stdin.isTTY) {
  const again = await ask('Repeat password: ', true);
  if (again !== password) { console.error('Passwords do not match.'); process.exit(1); }
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const hash = await hashPassword(password);
  if (reset) {
    const r = await client.query(
      `UPDATE users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, locked_until = NULL
        WHERE lower(email) = $1 RETURNING id`, [email, hash]);
    if (!r.rowCount) { console.error('No account with that email.'); process.exitCode = 1; }
    else {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [r.rows[0].id]);
      console.log('Password reset. All devices have been signed out.');
    }
  } else {
    const count = (await client.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n;
    if (count > 0) { console.error('An owner account already exists. Use npm run reset-password instead.'); process.exitCode = 1; }
    else {
      await client.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [email, hash]);
      console.log(`Owner account created for ${email}.`);
    }
  }
} finally {
  await client.end();
}

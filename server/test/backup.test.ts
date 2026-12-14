// Backup tests. Needs (besides the api.test.ts variables):
//   TEST_S3_ENDPOINT          an S3-compatible server, e.g. `moto_server -p 5055`
//   TEST_RESTORE_DATABASE_URL an empty, migrated database (owner role) to restore into
// Google Drive is replaced by a small fake that speaks the same API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { AwsClient } from 'aws4fetch';

const APP_DB = process.env.TEST_DATABASE_URL!;
const OWNER_DB = process.env.TEST_OWNER_DATABASE_URL!;
const RESTORE_DB = process.env.TEST_RESTORE_DATABASE_URL!;
const S3 = process.env.TEST_S3_ENDPOINT!;
if (!APP_DB || !OWNER_DB || !RESTORE_DB || !S3) throw new Error('Set TEST_DATABASE_URL, TEST_OWNER_DATABASE_URL, TEST_RESTORE_DATABASE_URL, TEST_S3_ENDPOINT');

// ─── fake Google (OAuth token endpoint + the Drive calls we use) ───
const drive = { files: new Map<string, { name: string; parents: string[]; mime: string; data: Buffer; created: string }>(), fail: false, tokens: 0 };
const google = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://x');
    const json = (code: number, obj: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/token') {
      const p = new URLSearchParams(body.toString());
      if (p.get('refresh_token') !== 'good-refresh-token') return json(400, { error: 'invalid_grant' });
      drive.tokens++;
      return json(200, { access_token: 'access-1', expires_in: 3600 });
    }
    if (req.headers.authorization !== 'Bearer access-1') return json(401, { error: 'unauthorized' });
    if (drive.fail) return json(503, { error: 'backendError' });
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      let files = [...drive.files.entries()].map(([id, f]) => ({ id, ...f }));
      const byName = /name = '([^']+)'/.exec(q);
      const inParent = /'([^']+)' in parents/.exec(q);
      if (byName) files = files.filter(f => f.name === byName[1] && f.mime === 'application/vnd.google-apps.folder');
      if (inParent) files = files.filter(f => f.parents.includes(inParent[1]));
      return json(200, { files: files.map(f => ({ id: f.id, name: f.name, createdTime: f.created, size: String(f.data.length) })) });
    }
    if (url.pathname === '/drive/v3/files' && req.method === 'POST') {
      const meta = JSON.parse(body.toString());
      const id = randomUUID();
      drive.files.set(id, { name: meta.name, parents: [], mime: meta.mimeType, data: Buffer.alloc(0), created: new Date().toISOString() });
      return json(200, { id });
    }
    if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      const boundary = /boundary=(\S+)/.exec(req.headers['content-type']!)![1];
      const parts = body.toString('latin1').split(`--${boundary}`);
      const meta = JSON.parse(parts[1].split('\r\n\r\n')[1]);
      const media = parts[2].slice(parts[2].indexOf('\r\n\r\n') + 4, -2);
      const id = randomUUID();
      drive.files.set(id, { name: meta.name, parents: meta.parents, mime: meta.mimeType, data: Buffer.from(media, 'latin1'), created: new Date().toISOString() });
      return json(200, { id });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (m && req.method === 'GET' && url.searchParams.get('alt') === 'media') {
      const f = drive.files.get(m[1]); if (!f) return json(404, {});
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(f.data);
    }
    if (m && req.method === 'DELETE') { drive.files.delete(m[1]); res.writeHead(204); return res.end(); }
    json(404, { error: 'not handled by fake' });
  });
});
await new Promise<void>(r => google.listen(0, '127.0.0.1', r));
const googleBase = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;

// ─── server config (must be set before importing the app) ───
const BUCKET = `mt-test-${randomBytes(4).toString('hex')}`;
const KEY = randomBytes(32).toString('base64');
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: APP_DB, APP_ORIGIN: 'http://localhost:3000', TRUST_PROXY: '1',
  BACKUP_ENCRYPTION_KEY: KEY, BACKUP_KEEP: '2',
  S3_ENDPOINT: S3, S3_REGION: 'us-east-1', S3_BUCKET: BUCKET, S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
  GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REFRESH_TOKEN: 'good-refresh-token',
  TEST_GOOGLE_TOKEN_URL: `${googleBase}/token`, TEST_GOOGLE_API_BASE: googleBase,
});

const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { hashPassword } = await import('../src/lib/password.js');
const { open, seal, parseKey } = await import('../src/backup/crypto.js');
const { parseSnapshot, restoreSnapshot } = await import('../src/backup/snapshot.js');

const aws = new AwsClient({ accessKeyId: 'test', secretAccessKey: 'test', service: 's3', region: 'us-east-1' });
const owner = new pg.Client({ connectionString: OWNER_DB });
let server: Server;
let base: string;
let cookie = '';

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'x-requested-with': 'marstapes', 'x-forwarded-for': '10.9.0.1',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function s3Keys(): Promise<string[]> {
  const xml = await (await aws.fetch(`${S3}/${BUCKET}?list-type=2`)).text();
  return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1]);
}
const driveBackups = () => [...drive.files.values()].filter(f => f.name.endsWith('.mtb'));

before(async () => {
  await owner.connect();
  await owner.query('TRUNCATE users, sessions, receipts, receipt_items, receipt_revisions, payments, backup_runs CASCADE');
  await owner.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', ['owner@example.com', await hashPassword('correct horse battery')]);
  assert.equal((await aws.fetch(`${S3}/${BUCKET}`, { method: 'PUT' })).status, 200, 'create test bucket');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await call('POST', '/api/auth/login', { email: 'owner@example.com', password: 'correct horse battery' })).status, 200);
  // Some real data: two receipts, a payment, an edit, a delete.
  const item = (id: string, qty: number, rate: number) => ({ id, particular: `Tape ${id}`, qty, unit: 'Roll', rate });
  await call('PUT', '/api/receipts/r1', { receiptNo: 'MRS-1', date: '01/12/2026', customerName: 'A', lineItems: [item('a', 10, 50)] });
  await call('PUT', '/api/receipts/r2', { receiptNo: 'MRS-2', date: '02/12/2026', customerName: 'B', lineItems: [item('b', 3, 99.99)] });
  await call('POST', '/api/receipts/r1/payments', { amount: 200, method: 'upi', paidOn: '2026-12-10', reference: 'U1' });
  await call('PUT', '/api/receipts/r1', { receiptNo: 'MRS-1', date: '01/12/2026', customerName: 'A Traders', lineItems: [item('a', 10, 50)] });
  await call('DELETE', '/api/receipts/r2');
});

after(async () => {
  server.close();
  google.close();
  await pool.end();
  await owner.end();
});

test('encryption: round trip, wrong key and tampering are caught', () => {
  const key = parseKey(KEY);
  const sealed = seal(Buffer.from('{"hello":"world"}'), key);
  assert.equal(open(sealed, key).toString(), '{"hello":"world"}');
  assert.ok(!sealed.includes(Buffer.from('hello')), 'ciphertext must not contain plaintext');
  assert.throws(() => open(sealed, randomBytes(32)), /wrong BACKUP_ENCRYPTION_KEY/);
  const bad = Buffer.from(sealed); bad[bad.length - 1] ^= 1;
  assert.throws(() => open(bad, key), /damaged/);
});

test('manual backup goes to both S3 and Google Drive, encrypted', async () => {
  const r = await call('POST', '/api/backups/run');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.results.map((x: { destination: string; ok: boolean }) => [x.destination, x.ok]), [['s3', true], ['gdrive', true]]);

  const keys = await s3Keys();
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^marstapes-backups\/marstapes-backup-.*\.mtb$/);
  assert.equal(driveBackups().length, 1);
  assert.ok([...drive.files.values()].some(f => f.name === 'MarsTapes backups' && f.mime === 'application/vnd.google-apps.folder'));

  // Both copies decrypt to the same full snapshot, incl. deleted receipt, history and payment.
  const fromS3 = Buffer.from(await (await aws.fetch(`${S3}/${BUCKET}/${keys[0]}`)).arrayBuffer());
  for (const copy of [fromS3, driveBackups()[0].data]) {
    assert.ok(!copy.includes(Buffer.from('A Traders')), 'customer names must not be readable in storage');
    const snap = parseSnapshot(open(copy, parseKey(KEY)));
    assert.deepEqual(snap.counts, { users: 1, receipts: 2, receipt_items: 2, receipt_revisions: 4, payments: 1 });
    assert.ok(!('sessions' in snap.tables), 'sessions are never backed up');
  }

  const status = (await call('GET', '/api/backups')).json;
  assert.equal(status.enabled, true);
  assert.ok(status.destinations.every((d: { lastAttemptOk: boolean; lastSuccessAt: string }) => d.lastAttemptOk && d.lastSuccessAt));
});

test('if Google is down, S3 still gets the backup and the failure is reported', async () => {
  drive.fail = true;
  const r = await call('POST', '/api/backups/run');
  drive.fail = false;
  assert.equal(r.status, 207);
  const byDest = Object.fromEntries(r.json.results.map((x: { destination: string; ok: boolean }) => [x.destination, x.ok]));
  assert.deepEqual(byDest, { s3: true, gdrive: false });
  assert.equal((await s3Keys()).length, 2);
  const g = r.json.status.destinations.find((d: { id: string }) => d.id === 'gdrive');
  assert.equal(g.lastAttemptOk, false);
  assert.match(g.lastError, /HTTP 503/);
  assert.ok(g.lastSuccessAt, 'still shows when it last worked');
});

test('retention keeps only the newest BACKUP_KEEP files per destination', async () => {
  await call('POST', '/api/backups/run');
  await call('POST', '/api/backups/run');
  assert.equal((await s3Keys()).length, 2);
  assert.equal(driveBackups().length, 2);
});

test('restore into an empty database brings everything back', async () => {
  const keys = (await s3Keys()).sort();
  const latest = Buffer.from(await (await aws.fetch(`${S3}/${BUCKET}/${keys[keys.length - 1]}`)).arrayBuffer());
  const snap = parseSnapshot(open(latest, parseKey(KEY)));
  const target = new pg.Client({ connectionString: RESTORE_DB });
  await target.connect();
  try {
    await target.query('TRUNCATE users CASCADE');
    await restoreSnapshot(target, snap, { replace: false });
    await assert.rejects(restoreSnapshot(target, snap, { replace: false }), /already has data/);
    await restoreSnapshot(target, snap, { replace: true });

    const uid = (await target.query('SELECT id FROM users')).rows[0].id;
    await target.query("SELECT set_config('app.user_id', $1, false)", [uid]);
    const r1 = (await target.query("SELECT customer_name, grand_total, deleted_at FROM receipts WHERE client_id = 'r1'")).rows[0];
    assert.deepEqual([r1.customer_name, r1.grand_total, r1.deleted_at], ['A Traders', '500.00', null]);
    const r2 = (await target.query("SELECT deleted_at FROM receipts WHERE client_id = 'r2'")).rows[0];
    assert.ok(r2.deleted_at, 'soft-deleted receipt restored as deleted');
    const pay = (await target.query('SELECT amount, method, reference FROM payments')).rows;
    assert.deepEqual(pay.map(p => [p.amount, p.method, p.reference]), [['200.00', 'upi', 'U1']]);
    assert.equal((await target.query('SELECT COUNT(*)::int AS n FROM receipt_revisions')).rows[0].n, 4);
  } finally {
    await target.end();
  }
});

test('backup endpoints need a session', async () => {
  const saved = cookie; cookie = '';
  assert.equal((await call('GET', '/api/backups')).status, 401);
  assert.equal((await call('POST', '/api/backups/run')).status, 401);
  cookie = saved;
});

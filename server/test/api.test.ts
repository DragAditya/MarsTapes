// Integration tests against a real Postgres.
// Needs TEST_DATABASE_URL (app role) and TEST_OWNER_DATABASE_URL (owner role),
// pointing at a migrated database with sql/app-role-grants.sql applied.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';

const APP_DB = process.env.TEST_DATABASE_URL;
const OWNER_DB = process.env.TEST_OWNER_DATABASE_URL;
if (!APP_DB || !OWNER_DB) throw new Error('Set TEST_DATABASE_URL and TEST_OWNER_DATABASE_URL');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = APP_DB;
process.env.APP_ORIGIN = 'http://localhost:3000';
process.env.TRUST_PROXY = '1'; // lets each test use its own X-Forwarded-For "IP"

const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db.js');
const { hashPassword } = await import('../src/lib/password.js');

const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery';
let server: Server;
let base: string;
const owner = new pg.Client({ connectionString: OWNER_DB });

before(async () => {
  await owner.connect();
  await owner.query('TRUNCATE users, sessions, receipts, receipt_items, receipt_revisions, payments CASCADE');
  await owner.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [EMAIL, await hashPassword(PASSWORD)]);
  // FORCE ROW LEVEL SECURITY applies to the owner role too, so give this connection the user's id.
  await owner.query("SELECT set_config('app.user_id', (SELECT id::text FROM users LIMIT 1), false)");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  await pool.end();
  await owner.end();
});

// ─── tiny client with a cookie jar ───

class Client {
  cookie = '';
  constructor(public ip: string) {}
  async req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = {
      'x-forwarded-for': this.ip,
      'x-requested-with': 'marstapes',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(this.cookie ? { cookie: this.cookie } : {}),
      ...extra,
    };
    const res = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, headers: res.headers, setCookie: set, json: text ? JSON.parse(text) : null };
  }
  login(email = EMAIL, password = PASSWORD) { return this.req('POST', '/api/auth/login', { email, password }); }
}

const receipt = (over: Record<string, unknown> = {}) => ({
  receiptNo: 'MRS-2026-001',
  date: '14/12/2026',
  customerName: 'Patil Traders',
  lineItems: [
    { id: 'item1', particular: 'Brown tape 2in', qty: 10, unit: 'Roll', rate: 35.5, amount: 1 },
    { id: 'item2', particular: 'Clear tape', qty: 2.5, unit: 'Box', rate: 120, amount: 999999 },
  ],
  subtotal: 1, grandTotal: 1, // tampered: must be ignored
  createdAt: 1765700000000,
  ...over,
});

// ─── tests ───

test('security headers are set and x-powered-by is hidden', async () => {
  const r = await new Client('10.0.0.1').req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('receipts need a session', async () => {
  const r = await new Client('10.0.0.2').req('GET', '/api/receipts');
  assert.equal(r.status, 401);
});

test('writes without the CSRF header or from another origin are refused', async () => {
  const c = new Client('10.0.0.3');
  const noHeader = await c.req('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD }, { 'x-requested-with': '' });
  assert.equal(noHeader.status, 403);
  const evil = await c.req('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD }, { origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
});

test('wrong email and wrong password get the same answer', async () => {
  const c = new Client('10.0.0.4');
  const a = await c.login('nobody@example.com', 'whatever-password');
  const b = await c.login(EMAIL, 'wrong-password-here');
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.deepEqual(a.json, b.json);
  await owner.query('UPDATE users SET failed_logins = 0, locked_until = NULL');
});

test('login sets an HttpOnly SameSite=Strict cookie and only the token hash is stored', async () => {
  const c = new Client('10.0.0.5');
  const r = await c.login();
  assert.equal(r.status, 200);
  assert.match(r.setCookie!, /HttpOnly/i);
  assert.match(r.setCookie!, /SameSite=Strict/i);
  const token = c.cookie.split('=')[1];
  const stored = await owner.query('SELECT 1 FROM sessions WHERE token_hash = $1', [token]);
  assert.equal(stored.rowCount, 0, 'raw token must never be stored');
  assert.equal((await c.req('GET', '/api/auth/me')).json.user.email, EMAIL);
});

test('receipts: server recomputes totals, keeps history, tracks payments', async () => {
  const c = new Client('10.0.0.6');
  await c.login();

  // Create — tampered totals are ignored. 10×35.50 + 2.5×120 = 355 + 300 = 655
  const created = await c.req('PUT', '/api/receipts/rcpt1', receipt());
  assert.equal(created.status, 201);
  const r1 = created.json.receipt;
  assert.equal(r1.grandTotal, 655);
  assert.equal(r1.lineItems[1].amount, 300);
  assert.equal(r1.totalInWords, 'Six Hundred Fifty Five');
  assert.deepEqual(r1.payment, { paid: 0, balance: 655, status: 'unpaid' });

  // Saving the same thing again doesn't add noise to history
  await c.req('PUT', '/api/receipts/rcpt1', receipt());

  // Part payment by UPI
  const p1 = await c.req('POST', '/api/receipts/rcpt1/payments',
    { amount: 400, method: 'upi', paidOn: '2026-12-14', reference: 'UPI123' });
  assert.equal(p1.status, 201);
  assert.deepEqual(p1.json.receipt.payment, { paid: 400, balance: 255, status: 'partial' });

  // Can't pay more than what's left
  const over = await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 255.01, method: 'cash', paidOn: '2026-12-14' });
  assert.equal(over.status, 409);
  assert.equal(over.json.code, 'overpayment');

  // Can't edit the receipt to below what's been received
  const shrink = await c.req('PUT', '/api/receipts/rcpt1', receipt({ lineItems: [{ id: 'item1', particular: 'x', qty: 1, unit: 'Roll', rate: 10 }] }));
  assert.equal(shrink.status, 409);
  assert.equal(shrink.json.code, 'total_below_paid');

  // Rest in cash → fully paid
  const p2 = await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 255, method: 'cash', paidOn: '2026-12-14' });
  assert.equal(p2.json.receipt.payment.status, 'paid');
  assert.equal(p2.json.receipt.payment.balance, 0);

  // Void the cash payment → balance comes back, payment stays in the list
  const v = await c.req('POST', `/api/payments/${p2.json.payment.id}/void`, { reason: 'entered twice' });
  assert.equal(v.status, 200);
  assert.deepEqual(v.json.receipt.payment, { paid: 400, balance: 255, status: 'partial' });
  const list = await c.req('GET', '/api/receipts/rcpt1/payments');
  assert.equal(list.json.payments.length, 2);
  assert.equal(list.json.payments.filter((p: { voided: boolean }) => p.voided).length, 1);

  // Voiding twice fails cleanly
  assert.equal((await c.req('POST', `/api/payments/${p2.json.payment.id}/void`, {})).status, 404);

  // Edit (valid) → history has created + updated
  const edit = await c.req('PUT', '/api/receipts/rcpt1', receipt({ customerName: 'Patil Traders Pvt' }));
  assert.equal(edit.status, 200);
  assert.equal(edit.json.receipt.version, 2);
  const hist = await c.req('GET', '/api/receipts/rcpt1/history');
  assert.deepEqual(hist.json.history.map((h: { action: string }) => h.action), ['updated', 'created']);
  assert.equal(hist.json.history[0].snapshot.customerName, 'Patil Traders');

  // Summary
  const s = await c.req('GET', '/api/summary');
  assert.equal(s.json.billed, 655);
  assert.equal(s.json.received, 400);
  assert.equal(s.json.outstanding, 255);
  assert.deepEqual(s.json.byMethod, [{ method: 'upi', total: 400, count: 1 }]);
});

test('duplicate receipt numbers are refused', async () => {
  const c = new Client('10.0.0.7');
  await c.login();
  const dup = await c.req('PUT', '/api/receipts/rcpt2', receipt());
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'receipt_no_taken');
});

test('delete is soft, and import never brings a deleted receipt back', async () => {
  const c = new Client('10.0.0.8');
  await c.login();
  await c.req('PUT', '/api/receipts/rcpt3', receipt({ receiptNo: 'MRS-2026-003' }));
  assert.equal((await c.req('DELETE', '/api/receipts/rcpt3')).status, 204);
  const list = await c.req('GET', '/api/receipts');
  assert.ok(!list.json.receipts.some((r: { id: string }) => r.id === 'rcpt3'));
  const row = await owner.query("SELECT deleted_at FROM receipts WHERE client_id = 'rcpt3'");
  assert.ok(row.rows[0].deleted_at, 'row still in database');

  const imp = await c.req('POST', '/api/receipts/import', {
    receipts: [
      { ...receipt({ receiptNo: 'MRS-2026-003' }), id: 'rcpt3' },          // deleted: skipped silently
      { ...receipt({ receiptNo: 'MRS-2026-004' }), id: 'local4' },         // new: imported
      { ...receipt({ receiptNo: 'MRS-2026-001' }), id: 'local5' },         // number clash: reported
    ],
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.imported, 1);
  assert.deepEqual(imp.json.skipped.map((s: { id: string }) => s.id), ['local5']);
});

test('bad input is rejected', async () => {
  const c = new Client('10.0.0.9');
  await c.login();
  assert.equal((await c.req('PUT', '/api/receipts/bad%20id', receipt())).status, 400);
  assert.equal((await c.req('PUT', '/api/receipts/x1', receipt({ lineItems: [{ id: 'a', qty: -1, rate: 5 }] }))).status, 400);
  assert.equal((await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 1, method: 'bitcoin', paidOn: '2026-12-14' })).status, 400);
  assert.equal((await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 1, method: 'cash', paidOn: '2099-01-01' })).status, 400);
  assert.equal((await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 1, method: 'cash', paidOn: '2026-02-30' })).status, 400);
  assert.equal((await c.req('POST', '/api/receipts/rcpt1/payments', { amount: 1, method: 'cash', paidOn: '2026-12-14', admin: true })).status, 400);
  assert.equal((await c.req('POST', `/api/payments/not-a-uuid/void`, {})).status, 400);
});

test('database: RLS hides rows without a user, and the app role cannot delete history', async () => {
  const app = new pg.Client({ connectionString: APP_DB });
  await app.connect();
  try {
    const visible = await app.query('SELECT COUNT(*)::int AS n FROM receipts');
    assert.equal(visible.rows[0].n, 0, 'no app.user_id → no rows');
    await assert.rejects(app.query('DELETE FROM payments'), /permission denied/);
    await assert.rejects(app.query('DELETE FROM receipts'), /permission denied/);
    await assert.rejects(app.query('UPDATE payments SET amount = 1'), /permission denied/);
    await assert.rejects(app.query('DELETE FROM receipt_revisions'), /permission denied/);
    await assert.rejects(app.query("INSERT INTO users (email, password_hash) VALUES ('x@y.z', 'x')"), /permission denied/);
  } finally {
    await app.end();
  }
});

test('changing the password signs out other devices', async () => {
  const phone = new Client('10.0.1.1');
  const laptop = new Client('10.0.1.2');
  await phone.login();
  await laptop.login();
  const NEW = 'a brand new password';
  const r = await laptop.req('POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW });
  assert.equal(r.status, 200);
  assert.equal((await phone.req('GET', '/api/receipts')).status, 401);
  assert.equal((await laptop.req('GET', '/api/receipts')).status, 200, 'the device that changed it stays signed in');
  // put it back for other tests
  await owner.query('UPDATE users SET password_hash = $1', [await hashPassword(PASSWORD)]);
});

test('logout ends the session on the server', async () => {
  const c = new Client('10.0.1.3');
  await c.login();
  const cookie = c.cookie;
  await c.req('POST', '/api/auth/logout');
  c.cookie = cookie; // replaying the old cookie must not work
  assert.equal((await c.req('GET', '/api/receipts')).status, 401);
});

test('account locks after repeated wrong passwords', async () => {
  const c = new Client('10.0.2.1');
  for (let i = 0; i < 5; i++) assert.equal((await c.login(EMAIL, 'wrong-password-' + i)).status, 401);
  const locked = await c.login(); // even the right password is refused while locked
  assert.equal(locked.status, 429);
  await owner.query('UPDATE users SET failed_logins = 0, locked_until = NULL');
});

test('per-IP login rate limit kicks in', async () => {
  const c = new Client('10.0.3.1');
  let last = 0;
  for (let i = 0; i < 11; i++) last = (await c.login('nobody@example.com', 'x')).status;
  assert.equal(last, 429);
});

test('sessions last a year and slide forward when the device is used', async () => {
  const c = new Client('10.0.4.1');
  const login = await c.login();
  const days = (cookie: string | null) => (new Date(/expires=([^;]+)/i.exec(cookie!)![1]).getTime() - Date.now()) / 86_400_000;
  assert.ok(days(login.setCookie) > 364, 'login cookie lasts about a year');

  // Pretend this device was last used 200 days ago and the session ends in 165 days.
  const token = c.cookie.split('=')[1];
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(token).digest('hex');
  await owner.query(
    "UPDATE sessions SET last_seen_at = now() - interval '200 days', expires_at = now() + interval '165 days' WHERE token_hash = $1",
    [hash],
  );
  const r = await c.req('GET', '/api/receipts');
  assert.equal(r.status, 200, 'still signed in');
  assert.ok(days(r.setCookie) > 364, 'cookie renewed for another year');
  const row = (await owner.query('SELECT expires_at FROM sessions WHERE token_hash = $1', [hash])).rows[0];
  assert.ok((new Date(row.expires_at).getTime() - Date.now()) / 86_400_000 > 364, 'server-side expiry renewed too');

  // Unused for longer than the idle limit → signed out.
  await owner.query("UPDATE sessions SET last_seen_at = now() - interval '400 days' WHERE token_hash = $1", [hash]);
  assert.equal((await c.req('GET', '/api/receipts')).status, 401);
});

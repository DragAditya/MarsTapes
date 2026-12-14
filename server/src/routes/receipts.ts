import { Router } from 'express';
import { z } from 'zod';
import { withUser, type Db } from '../db.js';
import { h, HttpError } from '../middleware.js';
import { fromPaise, lineAmountPaise, toPaise } from '../lib/money.js';
import { paiseToWords } from '../lib/words.js';
import { log } from '../lib/log.js';

export const receiptsRouter = Router();

// ─── Validation ─────────────────────────────────────────────────────────

const clientId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'invalid id');
const MAX_MONEY = 1_000_000_000; // ₹100 crore, well above anything this shop will bill

const lineItemSchema = z.object({
  id: clientId,
  particular: z.string().max(300).default(''),
  qty: z.number().finite().min(0).max(10_000_000),
  unit: z.string().max(30).default(''),
  rate: z.number().finite().min(0).max(MAX_MONEY),
  // amount / subtotal / grandTotal sent by the browser are ignored on purpose:
  // the server recomputes them so they can't be tampered with.
});

const receiptSchema = z.object({
  receiptNo: z.string().trim().min(1, 'is required').max(50),
  date: z.string().trim().max(20).default(''),
  customerName: z.string().trim().max(200).default(''),
  lineItems: z.array(lineItemSchema).max(200),
  createdAt: z.number().int().positive().optional(),
});

const importSchema = z.object({
  receipts: z.array(receiptSchema.extend({ id: clientId })).max(1000),
});

const PAYMENT_METHODS = ['cash', 'upi', 'bank_transfer', 'card', 'cheque', 'other'] as const;

const paymentSchema = z.object({
  amount: z.number().finite().positive().max(MAX_MONEY),
  method: z.enum(PAYMENT_METHODS),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').refine(v => {
    const d = new Date(`${v}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return false;
    // Allow up to one day ahead for timezone differences, nothing further.
    return d.getTime() <= Date.now() + 86_400_000 && d.getUTCFullYear() >= 2000;
  }, 'is not a valid date'),
  reference: z.string().trim().max(100).default(''),
  note: z.string().trim().max(500).default(''),
}).strict();

const voidSchema = z.object({ reason: z.string().trim().max(300).default('') }).strict();

type ReceiptInput = z.infer<typeof receiptSchema>;

// ─── Helpers ────────────────────────────────────────────────────────────

function computeTotals(input: ReceiptInput) {
  const items = input.lineItems.map((item, position) => {
    const qty = Math.round(item.qty * 1000) / 1000;
    const rate = Math.round(item.rate * 100) / 100;
    return { ...item, qty, rate, position, amountPaise: lineAmountPaise(qty, rate) };
  });
  const subtotalPaise = items.reduce((sum, i) => sum + i.amountPaise, 0);
  if (subtotalPaise > MAX_MONEY * 100) throw new HttpError(400, 'Receipt total is too large.');
  return { items, subtotalPaise, grandTotalPaise: subtotalPaise };
}

const RECEIPT_SELECT = `
  SELECT r.id, r.client_id, r.receipt_no, r.receipt_date, r.customer_name, r.subtotal, r.grand_total,
         r.total_in_words, r.client_created_at, r.created_at, r.updated_at, r.version,
         COALESCE(p.paid, 0) AS paid,
         COALESCE(it.items, '[]'::json) AS items
    FROM receipts r
    LEFT JOIN LATERAL (
      SELECT SUM(amount) AS paid FROM payments WHERE receipt_id = r.id AND voided_at IS NULL
    ) p ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
               'id', client_item_id, 'particular', particular, 'qty', qty,
               'unit', unit, 'rate', rate, 'amount', amount) ORDER BY position) AS items
        FROM receipt_items WHERE receipt_id = r.id
    ) it ON true`;

interface ApiLineItem { id: string; particular: string; qty: number; unit: string; rate: number; amount: number }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApi(row: any) {
  const totalPaise = toPaise(row.grand_total);
  const paidPaise = toPaise(row.paid);
  const balancePaise = totalPaise - paidPaise;
  return {
    id: row.client_id,
    receiptNo: row.receipt_no,
    date: row.receipt_date,
    customerName: row.customer_name,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    lineItems: row.items.map((i: any): ApiLineItem => ({
      id: i.id, particular: i.particular, qty: Number(i.qty), unit: i.unit,
      rate: Number(i.rate), amount: Number(i.amount),
    })),
    subtotal: Number(row.subtotal),
    grandTotal: Number(row.grand_total),
    totalInWords: row.total_in_words,
    createdAt: row.client_created_at ? Number(row.client_created_at) : new Date(row.created_at).getTime(),
    updatedAt: new Date(row.updated_at).getTime(),
    version: row.version,
    payment: {
      paid: Number(fromPaise(paidPaise)),
      balance: Number(fromPaise(balancePaise)),
      status: paidPaise <= 0 ? (totalPaise === 0 ? 'paid' : 'unpaid') : balancePaise > 0 ? 'partial' : 'paid',
    },
  };
}

async function loadReceipt(db: Db, id: string, opts: { lock?: boolean; includeDeleted?: boolean } = {}) {
  // Lock the row first (FOR UPDATE can't be combined with the aggregate query).
  const base = await db.query(
    `SELECT id, deleted_at FROM receipts WHERE client_id = $1 ${opts.lock ? 'FOR UPDATE' : ''}`,
    [id],
  );
  const found = base.rows[0];
  if (!found || (found.deleted_at && !opts.includeDeleted)) return null;
  const { rows } = await db.query(`${RECEIPT_SELECT} WHERE r.id = $1`, [found.id]);
  return { row: rows[0], deleted: !!found.deleted_at };
}

function snapshotOf(api: ReturnType<typeof toApi>) {
  // What we keep in history: the receipt as it was, minus derived payment info.
  const { payment: _payment, version: _version, updatedAt: _updatedAt, ...rest } = api;
  return rest;
}

async function writeItems(db: Db, userId: string, receiptUuid: string, items: ReturnType<typeof computeTotals>['items']) {
  await db.query('DELETE FROM receipt_items WHERE receipt_id = $1', [receiptUuid]);
  if (items.length === 0) return;
  // One parameterised multi-row insert.
  const values: unknown[] = [];
  const tuples = items.map((item, i) => {
    const b = i * 9;
    values.push(receiptUuid, userId, item.position, item.id, item.particular, item.qty, item.unit, item.rate, fromPaise(item.amountPaise));
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`;
  });
  await db.query(
    `INSERT INTO receipt_items (receipt_id, user_id, position, client_item_id, particular, qty, unit, rate, amount)
     VALUES ${tuples.join(',')}`,
    values,
  );
}

async function insertReceipt(db: Db, userId: string, id: string, input: ReceiptInput) {
  const { items, subtotalPaise, grandTotalPaise } = computeTotals(input);
  const { rows } = await db.query(
    `INSERT INTO receipts (user_id, client_id, receipt_no, receipt_date, customer_name, subtotal, grand_total,
                           total_in_words, client_created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [userId, id, input.receiptNo, input.date, input.customerName, fromPaise(subtotalPaise),
      fromPaise(grandTotalPaise), paiseToWords(grandTotalPaise), input.createdAt ?? null],
  );
  await writeItems(db, userId, rows[0].id, items);
  const saved = await loadReceipt(db, id);
  await db.query(
    `INSERT INTO receipt_revisions (receipt_id, user_id, version, action, snapshot) VALUES ($1,$2,1,'created',$3)`,
    [rows[0].id, userId, JSON.stringify(snapshotOf(toApi(saved!.row)))],
  );
  return saved!.row;
}

async function receiptNoTaken(db: Db, receiptNo: string, exceptClientId: string) {
  const { rows } = await db.query(
    'SELECT 1 FROM receipts WHERE receipt_no = $1 AND deleted_at IS NULL AND client_id <> $2',
    [receiptNo, exceptClientId],
  );
  return rows.length > 0;
}

// ─── Receipts ───────────────────────────────────────────────────────────

receiptsRouter.get('/receipts', h(async (req, res) => {
  const receipts = await withUser(req.user!.userId, async db => {
    const { rows } = await db.query(`${RECEIPT_SELECT} WHERE r.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 5000`);
    return rows.map(toApi);
  });
  res.json({ receipts });
}));

/** Create or update a receipt (the app's "Save"). */
receiptsRouter.put('/receipts/:id', h(async (req, res) => {
  const id = clientId.parse(req.params.id);
  const input = receiptSchema.parse(req.body);
  const userId = req.user!.userId;

  const result = await withUser(userId, async db => {
    if (await receiptNoTaken(db, input.receiptNo, id)) {
      throw new HttpError(409, `Receipt number ${input.receiptNo} is already used by another receipt.`, 'receipt_no_taken');
    }
    const existing = await loadReceipt(db, id, { lock: true, includeDeleted: true });
    if (!existing) return { row: await insertReceipt(db, userId, id, input), created: true };

    const before = toApi(existing.row);
    const { items, subtotalPaise, grandTotalPaise } = computeTotals(input);
    const paidPaise = toPaise(existing.row.paid);
    if (grandTotalPaise < paidPaise) {
      throw new HttpError(409,
        `₹${fromPaise(paidPaise)} has already been received for this receipt, so its total can't go below that. Void a payment first.`,
        'total_below_paid');
    }

    // Nothing changed? Don't create a pointless history entry.
    const unchanged = !existing.deleted
      && before.receiptNo === input.receiptNo && before.date === input.date
      && before.customerName === input.customerName
      && JSON.stringify(before.lineItems.map((i: ApiLineItem) => [i.id, i.particular, i.qty, i.unit, i.rate]))
        === JSON.stringify(items.map(i => [i.id, i.particular, i.qty, i.unit, i.rate]));
    if (unchanged) return { row: existing.row, created: false };

    const newVersion = existing.row.version + 1;
    await db.query(
      `INSERT INTO receipt_revisions (receipt_id, user_id, version, action, snapshot) VALUES ($1,$2,$3,$4,$5)`,
      [existing.row.id, userId, newVersion, existing.deleted ? 'restored' : 'updated', JSON.stringify(snapshotOf(before))],
    );
    await db.query(
      `UPDATE receipts SET receipt_no=$2, receipt_date=$3, customer_name=$4, subtotal=$5, grand_total=$6,
              total_in_words=$7, updated_at=now(), deleted_at=NULL, version=$8
        WHERE id=$1`,
      [existing.row.id, input.receiptNo, input.date, input.customerName, fromPaise(subtotalPaise),
        fromPaise(grandTotalPaise), paiseToWords(grandTotalPaise), newVersion],
    );
    await writeItems(db, userId, existing.row.id, items);
    return { row: (await loadReceipt(db, id))!.row, created: false };
  });

  res.status(result.created ? 201 : 200).json({ receipt: toApi(result.row) });
}));

/** Soft delete. The receipt, its items, payments and history stay in the database. */
receiptsRouter.delete('/receipts/:id', h(async (req, res) => {
  const id = clientId.parse(req.params.id);
  const userId = req.user!.userId;
  await withUser(userId, async db => {
    const existing = await loadReceipt(db, id, { lock: true });
    if (!existing) return; // already gone: deleting twice is fine
    const newVersion = existing.row.version + 1;
    await db.query(
      `INSERT INTO receipt_revisions (receipt_id, user_id, version, action, snapshot) VALUES ($1,$2,$3,'deleted',$4)`,
      [existing.row.id, userId, newVersion, JSON.stringify(snapshotOf(toApi(existing.row)))],
    );
    await db.query('UPDATE receipts SET deleted_at = now(), version = $2 WHERE id = $1', [existing.row.id, newVersion]);
    log.info('receipt_deleted', { userId, receiptNo: existing.row.receipt_no });
  });
  res.status(204).end();
}));

/**
 * One-time upload of receipts that were only saved in the browser.
 * Receipts the server already knows (even deleted ones) are skipped, so this
 * is safe to call more than once and can't bring back something you deleted.
 */
receiptsRouter.post('/receipts/import', h(async (req, res) => {
  const { receipts } = importSchema.parse(req.body);
  const userId = req.user!.userId;
  const result = await withUser(userId, async db => {
    let imported = 0;
    const skipped: { id: string; receiptNo: string; reason: string }[] = [];
    for (const r of receipts) {
      const exists = await db.query('SELECT 1 FROM receipts WHERE client_id = $1', [r.id]);
      if (exists.rows.length) continue; // already on the server, nothing to report
      if (await receiptNoTaken(db, r.receiptNo, r.id)) {
        skipped.push({ id: r.id, receiptNo: r.receiptNo, reason: 'receipt number already used' });
        continue;
      }
      await insertReceipt(db, userId, r.id, r);
      imported++;
    }
    return { imported, skipped };
  });
  log.info('receipts_imported', { userId, imported: result.imported, skipped: result.skipped.length });
  res.json(result);
}));

/** Full edit history of one receipt, newest first. */
receiptsRouter.get('/receipts/:id/history', h(async (req, res) => {
  const id = clientId.parse(req.params.id);
  const history = await withUser(req.user!.userId, async db => {
    const { rows } = await db.query(
      `SELECT rv.version, rv.action, rv.snapshot, rv.created_at
         FROM receipt_revisions rv JOIN receipts r ON r.id = rv.receipt_id
        WHERE r.client_id = $1 ORDER BY rv.created_at DESC, rv.version DESC LIMIT 500`,
      [id],
    );
    return rows.map(r => ({ version: r.version, action: r.action, snapshot: r.snapshot, at: r.created_at }));
  });
  res.json({ history });
}));

// ─── Payments ───────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function paymentToApi(p: any) {
  return {
    id: p.id,
    amount: Number(p.amount),
    method: p.method,
    paidOn: p.paid_on,
    reference: p.reference,
    note: p.note,
    createdAt: p.created_at,
    voided: !!p.voided_at,
    voidedAt: p.voided_at,
    voidReason: p.void_reason,
  };
}

receiptsRouter.get('/receipts/:id/payments', h(async (req, res) => {
  const id = clientId.parse(req.params.id);
  const data = await withUser(req.user!.userId, async db => {
    const found = await loadReceipt(db, id);
    if (!found) throw new HttpError(404, 'Receipt not found. Save it first.');
    const { rows } = await db.query(
      'SELECT * FROM payments WHERE receipt_id = $1 ORDER BY paid_on DESC, created_at DESC',
      [found.row.id],
    );
    return { receipt: toApi(found.row), payments: rows.map(paymentToApi) };
  });
  res.json(data);
}));

receiptsRouter.post('/receipts/:id/payments', h(async (req, res) => {
  const id = clientId.parse(req.params.id);
  const input = paymentSchema.parse(req.body);
  const userId = req.user!.userId;
  const amountPaise = toPaise(input.amount);
  if (amountPaise <= 0) throw new HttpError(400, 'amount: must be at least ₹0.01');

  const data = await withUser(userId, async db => {
    // Row lock: two payments saved at the same moment can't both squeeze past the balance check.
    const found = await loadReceipt(db, id, { lock: true });
    if (!found) throw new HttpError(404, 'Receipt not found. Save it first.');
    const balance = toPaise(found.row.grand_total) - toPaise(found.row.paid);
    if (amountPaise > balance) {
      throw new HttpError(409, `That's more than what's left. Balance due is ₹${fromPaise(balance)}.`, 'overpayment');
    }
    const { rows } = await db.query(
      `INSERT INTO payments (receipt_id, user_id, amount, method, paid_on, reference, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [found.row.id, userId, fromPaise(amountPaise), input.method, input.paidOn, input.reference, input.note],
    );
    const updated = await loadReceipt(db, id);
    return { payment: paymentToApi(rows[0]), receipt: toApi(updated!.row) };
  });
  log.info('payment_recorded', { userId, method: input.method });
  res.status(201).json(data);
}));

receiptsRouter.post('/payments/:paymentId/void', h(async (req, res) => {
  const paymentId = z.string().uuid().parse(req.params.paymentId);
  const { reason } = voidSchema.parse(req.body ?? {});
  const userId = req.user!.userId;
  const data = await withUser(userId, async db => {
    const { rows } = await db.query(
      `UPDATE payments SET voided_at = now(), void_reason = $2
        WHERE id = $1 AND voided_at IS NULL RETURNING *`,
      [paymentId, reason],
    );
    if (!rows[0]) throw new HttpError(404, 'Payment not found or already voided.');
    const r = await db.query('SELECT client_id FROM receipts WHERE id = $1', [rows[0].receipt_id]);
    const updated = await loadReceipt(db, r.rows[0].client_id, { includeDeleted: true });
    return { payment: paymentToApi(rows[0]), receipt: toApi(updated!.row) };
  });
  log.security('payment_voided', { userId });
  res.json(data);
}));

// ─── Summary ────────────────────────────────────────────────────────────

receiptsRouter.get('/summary', h(async (req, res) => {
  const summary = await withUser(req.user!.userId, async db => {
    const totals = await db.query(`
      SELECT COUNT(*)::int AS receipts,
             COALESCE(SUM(r.grand_total), 0) AS billed,
             COALESCE(SUM(p.paid), 0) AS received,
             COUNT(*) FILTER (WHERE r.grand_total - COALESCE(p.paid, 0) > 0)::int AS with_balance
        FROM receipts r
        LEFT JOIN LATERAL (SELECT SUM(amount) AS paid FROM payments
                            WHERE receipt_id = r.id AND voided_at IS NULL) p ON true
       WHERE r.deleted_at IS NULL`);
    const byMethod = await db.query(`
      SELECT p.method, SUM(p.amount) AS total, COUNT(*)::int AS count
        FROM payments p JOIN receipts r ON r.id = p.receipt_id
       WHERE p.voided_at IS NULL AND r.deleted_at IS NULL
       GROUP BY p.method ORDER BY p.method`);
    const t = totals.rows[0];
    const billed = toPaise(t.billed);
    const received = toPaise(t.received);
    return {
      receipts: t.receipts,
      receiptsWithBalance: t.with_balance,
      billed: Number(fromPaise(billed)),
      received: Number(fromPaise(received)),
      outstanding: Number(fromPaise(billed - received)),
      byMethod: byMethod.rows.map(r => ({ method: r.method, total: Number(r.total), count: r.count })),
    };
  });
  res.json(summary);
}));

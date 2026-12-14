// Client for the MarsTapes server (server/). Same-origin only: the session
// lives in an HttpOnly cookie that JavaScript can't read.
import type { Receipt } from '@/types';

export const BACKEND_ENABLED = import.meta.env.VITE_USE_BACKEND === 'true';

export type PaymentMethod = 'cash' | 'upi' | 'bank_transfer' | 'card' | 'cheque' | 'other';

export const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: 'cash', label: 'Cash' },
  { value: 'upi', label: 'UPI' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'card', label: 'Card' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'other', label: 'Other' },
];

export interface PaymentStatus {
  paid: number;
  balance: number;
  status: 'unpaid' | 'partial' | 'paid';
}

export interface ServerReceipt extends Receipt {
  version: number;
  payment: PaymentStatus;
}

export interface Payment {
  id: string;
  amount: number;
  method: PaymentMethod;
  paidOn: string;
  reference: string;
  note: string;
  createdAt: string;
  voided: boolean;
  voidedAt: string | null;
  voidReason: string;
}

export interface Summary {
  receipts: number;
  receiptsWithBalance: number;
  billed: number;
  received: number;
  outstanding: number;
  byMethod: { method: PaymentMethod; total: number; count: number }[];
}

export interface BackupDestinationStatus {
  id: 's3' | 'gdrive';
  label: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastAttemptOk: boolean | null;
  lastError: string | null;
}

export interface BackupStatus {
  enabled: boolean;
  pendingChanges: boolean;
  running: boolean;
  everyHours: number;
  destinations: BackupDestinationStatus[];
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        // The server refuses writes without this header (CSRF protection).
        'X-Requested-With': 'marstapes',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ApiError(0, "Can't reach the server. Check your internet connection.");
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const d = data as { error?: string; code?: string } | null;
    throw new ApiError(res.status, d?.error || `Server error (${res.status})`, d?.code);
  }
  return data as T;
}

/** The parts of a receipt the server stores. Totals are left out: the server works them out. */
function receiptBody(r: Receipt) {
  return {
    receiptNo: r.receiptNo,
    date: r.date,
    customerName: r.customerName,
    createdAt: r.createdAt,
    lineItems: r.lineItems.map(i => ({
      id: i.id, particular: i.particular, qty: Number(i.qty) || 0, unit: i.unit, rate: Number(i.rate) || 0,
    })),
  };
}

export const api = {
  me: () => call<{ user: { email: string } }>('GET', '/auth/me'),
  login: (email: string, password: string) => call<{ user: { email: string } }>('POST', '/auth/login', { email, password }),
  logout: () => call<void>('POST', '/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) =>
    call<{ ok: true }>('POST', '/auth/password', { currentPassword, newPassword }),

  listReceipts: () => call<{ receipts: ServerReceipt[] }>('GET', '/receipts'),
  saveReceipt: (r: Receipt) => call<{ receipt: ServerReceipt }>('PUT', `/receipts/${encodeURIComponent(r.id)}`, receiptBody(r)),
  deleteReceipt: (id: string) => call<void>('DELETE', `/receipts/${encodeURIComponent(id)}`),
  importReceipts: (receipts: Receipt[]) =>
    call<{ imported: number; skipped: { id: string; receiptNo: string; reason: string }[] }>(
      'POST', '/receipts/import', { receipts: receipts.map(r => ({ id: r.id, ...receiptBody(r) })) }),

  listPayments: (receiptId: string) =>
    call<{ receipt: ServerReceipt; payments: Payment[] }>('GET', `/receipts/${encodeURIComponent(receiptId)}/payments`),
  addPayment: (receiptId: string, p: { amount: number; method: PaymentMethod; paidOn: string; reference: string; note: string }) =>
    call<{ receipt: ServerReceipt; payment: Payment }>('POST', `/receipts/${encodeURIComponent(receiptId)}/payments`, p),
  voidPayment: (paymentId: string, reason: string) =>
    call<{ receipt: ServerReceipt; payment: Payment }>('POST', `/payments/${encodeURIComponent(paymentId)}/void`, { reason }),

  summary: () => call<Summary>('GET', '/summary'),

  backupStatus: () => call<BackupStatus>('GET', '/backups'),
  runBackup: () => call<{ status: BackupStatus; results: { destination: string; ok: boolean; error?: string }[] }>('POST', '/backups/run'),
};

/** Fingerprint of the fields the server stores, used to spot unsynced changes. */
export function fingerprint(r: Receipt): string {
  const b = receiptBody(r);
  return JSON.stringify([b.receiptNo, b.date, b.customerName, b.lineItems.map(i => [i.id, i.particular, i.qty, i.unit, i.rate])]);
}

/** Server receipt → the plain Receipt shape the rest of the app uses. */
export function toLocalReceipt(r: ServerReceipt): Receipt {
  return {
    id: r.id, receiptNo: r.receiptNo, date: r.date, customerName: r.customerName,
    lineItems: r.lineItems, subtotal: r.subtotal, grandTotal: r.grandTotal,
    totalInWords: r.totalInWords, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

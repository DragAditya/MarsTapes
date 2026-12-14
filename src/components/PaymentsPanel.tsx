import { useCallback, useEffect, useState } from 'react';
import { Wallet, Loader2, Ban } from 'lucide-react';
import { useApp } from '@/store/AppContext';
import { useServer } from '@/store/ServerContext';
import { api, ApiError, PAYMENT_METHODS, type Payment, type PaymentMethod } from '@/lib/api';

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const methodLabel = (m: PaymentMethod) => PAYMENT_METHODS.find(x => x.value === m)?.label ?? m;

/**
 * Payments for the receipt that's open in the form. Only shows for receipts the
 * server has. All the maths (paid, balance) comes from the server.
 */
export function PaymentsPanel() {
  const { state, dispatch } = useApp();
  const server = useServer();
  const { currentReceipt, receipts, settings } = state;
  const color = settings.general.primaryColor;
  const symbol = settings.general.currencySymbol;
  const fmt = (n: number) => `${symbol}${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const saved = receipts.find(r => r.id === currentReceipt.id);
  const status = server.payments[currentReceipt.id];

  const [list, setList] = useState<Payment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('cash');
  const [paidOn, setPaidOn] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);

  const toast = useCallback((message: string, type: 'success' | 'error' | 'info') =>
    dispatch({ type: 'ADD_TOAST', payload: { message, type } }), [dispatch]);

  const receiptId = currentReceipt.id;
  const hasServerCopy = !!status;

  useEffect(() => {
    setList(null);
    setLoadError(null);
    setReference('');
    setPaidOn(todayIso());
    if (!hasServerCopy) return;
    let cancelled = false;
    api.listPayments(receiptId)
      .then(r => { if (!cancelled) { setList(r.payments); server.applyServerReceipt(r.receipt); } })
      .catch(e => { if (!cancelled) setLoadError(e instanceof Error ? e.message : 'Could not load payments'); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptId, hasServerCopy]);

  // Pre-fill the amount with what's left whenever the balance changes.
  useEffect(() => {
    if (status) setAmount(status.balance > 0 ? String(status.balance) : '');
  }, [status?.balance]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!server.enabled || server.authStatus !== 'signed_in') return null;

  const card = (body: React.ReactNode) => (
    <div className="w-full max-w-3xl mx-auto mb-6 bg-white rounded-xl border border-gray-200 p-5 sm:p-6">
      <div className="flex items-center gap-2 mb-4">
        <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ backgroundColor: color + '12' }}>
          <Wallet className="w-4 h-4" style={{ color }} />
        </div>
        <h2 className="text-base font-semibold text-gray-900">Payments</h2>
        {saved && <span className="text-xs font-mono text-gray-500 ml-1">{saved.receiptNo}</span>}
      </div>
      {body}
    </div>
  );

  if (!saved) {
    return card(
      <p className="text-sm text-gray-500 leading-relaxed">
        Save this receipt first. To record a payment on an older one, open it from Saved Receipts below.
      </p>,
    );
  }
  if (!status) {
    return card(
      <p className="text-sm text-gray-500 flex items-center gap-2">
        {server.syncStatus === 'error'
          ? <>This receipt isn&apos;t on the server yet. {server.syncError}</>
          : <><Loader2 className="w-4 h-4 animate-spin" /> Uploading this receipt…</>}
      </p>,
    );
  }

  const record = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) { toast('Enter an amount greater than zero', 'error'); return; }
    setBusy(true);
    try {
      const r = await api.addPayment(receiptId, { amount: Math.round(value * 100) / 100, method, paidOn, reference: reference.trim(), note: '' });
      server.applyServerReceipt(r.receipt);
      setList(l => [r.payment, ...(l ?? [])]);
      setReference('');
      server.refreshSummary();
      toast(`${fmt(r.payment.amount)} received by ${methodLabel(r.payment.method)}`, 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save the payment', 'error');
    } finally {
      setBusy(false);
    }
  };

  const voidPayment = async (p: Payment) => {
    const reason = window.prompt(`Void the ${fmt(p.amount)} ${methodLabel(p.method)} payment? It stays in the history, marked as voided.\n\nReason (optional):`);
    if (reason === null) return;
    try {
      const r = await api.voidPayment(p.id, reason.slice(0, 300));
      server.applyServerReceipt(r.receipt);
      setList(l => (l ?? []).map(x => (x.id === p.id ? r.payment : x)));
      server.refreshSummary();
      toast('Payment voided', 'info');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not void the payment', 'error');
    }
  };

  const statusLabel = { unpaid: 'Unpaid', partial: 'Part paid', paid: 'Paid in full' }[status.status];
  const statusClass = {
    unpaid: 'bg-red-50 text-red-700',
    partial: 'bg-amber-50 text-amber-700',
    paid: 'bg-emerald-50 text-emerald-700',
  }[status.status];
  const unsaved = !server.isSynced(currentReceipt) && currentReceipt.updatedAt > saved.updatedAt;

  return card(
    <>
      <div className="grid grid-cols-3 gap-3 mb-4">
        <Stat label="Total" value={fmt(status.paid + status.balance)} />
        <Stat label="Received" value={fmt(status.paid)} />
        <Stat label="Balance due" value={fmt(status.balance)} strong={status.balance > 0} />
      </div>
      <div className="flex items-center gap-2 mb-5">
        <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${statusClass}`}>{statusLabel}</span>
        {unsaved && <span className="text-xs text-gray-500">Figures are for the saved version. Save to update.</span>}
      </div>

      {status.balance > 0 && (
        <form onSubmit={record} className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_1fr_1.2fr_auto] gap-3 items-end mb-5">
          <Field label={`Amount (${symbol})`} htmlFor="pay-amount">
            <input id="pay-amount" type="number" inputMode="decimal" min="0.01" step="0.01" max={status.balance}
              value={amount} onChange={e => setAmount(e.target.value)}
              className="w-full h-10 px-3 border border-gray-200 rounded-lg text-sm text-gray-800 focus:outline-none focus:ring-2"
              style={{ ['--tw-ring-color' as string]: color + '40' }} />
          </Field>
          <Field label="Paid via" htmlFor="pay-method">
            <select id="pay-method" value={method} onChange={e => setMethod(e.target.value as PaymentMethod)}
              className="w-full h-10 px-2 border border-gray-200 rounded-lg text-sm text-gray-800 bg-white focus:outline-none focus:ring-2"
              style={{ ['--tw-ring-color' as string]: color + '40' }}>
              {PAYMENT_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </Field>
          <Field label="Date" htmlFor="pay-date">
            <input id="pay-date" type="date" value={paidOn} max={todayIso()} onChange={e => setPaidOn(e.target.value)}
              className="w-full h-10 px-2 border border-gray-200 rounded-lg text-sm text-gray-800 focus:outline-none focus:ring-2"
              style={{ ['--tw-ring-color' as string]: color + '40' }} />
          </Field>
          <Field label="Reference (optional)" htmlFor="pay-ref">
            <input id="pay-ref" type="text" maxLength={100} placeholder="UPI ref / cheque no."
              value={reference} onChange={e => setReference(e.target.value)}
              className="w-full h-10 px-3 border border-gray-200 rounded-lg text-sm text-gray-800 focus:outline-none focus:ring-2"
              style={{ ['--tw-ring-color' as string]: color + '40' }} />
          </Field>
          <button type="submit" disabled={busy}
            className="col-span-2 sm:col-span-1 h-10 px-4 text-sm font-medium text-white rounded-lg transition-opacity hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
            style={{ backgroundColor: color }}>
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            Record
          </button>
        </form>
      )}

      {loadError && <p className="text-sm text-red-600">{loadError}</p>}
      {list === null && !loadError && <p className="text-sm text-gray-400">Loading payments…</p>}
      {list && list.length === 0 && <p className="text-sm text-gray-400">No payments recorded yet.</p>}
      {list && list.length > 0 && (
        <ul className="divide-y divide-gray-100 border-t border-gray-100">
          {list.map(p => (
            <li key={p.id} className={`flex items-center gap-3 py-2.5 text-sm ${p.voided ? 'text-gray-400' : 'text-gray-700'}`}>
              <span className="w-24 shrink-0 tabular-nums">{p.paidOn.split('-').reverse().join('/')}</span>
              <span className="w-28 shrink-0">{methodLabel(p.method)}</span>
              <span className="flex-1 min-w-0 truncate text-gray-500" title={p.voided ? p.voidReason : p.reference}>
                {p.voided ? `Voided${p.voidReason ? `: ${p.voidReason}` : ''}` : p.reference}
              </span>
              <span className={`tabular-nums font-medium ${p.voided ? 'line-through' : ''}`}>{fmt(p.amount)}</span>
              {!p.voided ? (
                <button onClick={() => voidPayment(p)} title="Void this payment" aria-label="Void this payment"
                  className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50">
                  <Ban className="w-3.5 h-3.5" />
                </button>
              ) : <span className="w-7" />}
            </li>
          ))}
        </ul>
      )}
    </>,
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="rounded-lg bg-gray-50 px-3 py-2.5">
      <p className="text-xs text-gray-500 mb-0.5">{label}</p>
      <p className={`text-sm tabular-nums ${strong ? 'font-semibold text-gray-900' : 'font-medium text-gray-700'}`}>{value}</p>
    </div>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: React.ReactNode }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="block text-xs font-medium text-gray-600 mb-1.5">{label}</label>
      {children}
    </div>
  );
}

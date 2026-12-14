import { useApp } from '@/store/AppContext';
import { Receipt, RefreshCw, ChevronLeft, ChevronRight } from 'lucide-react';
import { useRef } from 'react';
import { useServer } from '@/store/ServerContext';

export function SavedReceipts() {
  const { state, dispatch } = useApp();
  const { receipts, settings } = state;
  const scrollRef = useRef<HTMLDivElement>(null);
  const server = useServer();
  const online = server.enabled && server.authStatus === 'signed_in';
  const symbol = settings.general.currencySymbol;
  const money = (n: number) => `${symbol}${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

  const handleLoad = (id: string) => {
    dispatch({ type: 'LOAD_RECEIPT', payload: id });
    dispatch({ type: 'SET_MOBILE_TAB', payload: 'form' });
    dispatch({ type: 'ADD_TOAST', payload: { message: 'Receipt loaded', type: 'success' } });
  };

  const scroll = (dir: 'left' | 'right') => {
    if (!scrollRef.current) return;
    const amount = 200;
    scrollRef.current.scrollBy({ left: dir === 'left' ? -amount : amount, behavior: 'smooth' });
  };

  return (
    <div className="mt-6 pt-6 border-t border-gray-200">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Receipt className="w-4 h-4" style={{ color: settings.general.primaryColor }} />
          <h3 className="text-sm font-semibold text-gray-900">Saved Receipts</h3>
        </div>
        <button
          onClick={() => dispatch({ type: 'ADD_TOAST', payload: { message: 'Receipts refreshed', type: 'success' } })}
          className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700 transition-colors"
        >
          <RefreshCw className="w-3 h-3" />
          Refresh
        </button>
      </div>

      <div className="relative">
        {receipts.length > 4 && (
          <button
            onClick={() => scroll('left')}
            className="absolute left-0 top-1/2 -translate-y-1/2 z-10 w-7 h-7 flex items-center justify-center bg-white border border-gray-200 rounded-full shadow-sm hover:bg-gray-50"
          >
            <ChevronLeft className="w-3.5 h-3.5 text-gray-600" />
          </button>
        )}

        <div
          ref={scrollRef}
          className="flex gap-2 overflow-x-auto scrollbar-hide py-1"
          style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
        >
          {receipts.map(receipt => (
            <button
              key={receipt.id}
              onClick={() => handleLoad(receipt.id)}
              className="flex items-center gap-2 px-3 py-2.5 bg-white border border-gray-200 rounded-lg hover:border-gray-300 transition-all shrink-0 text-left group"
              style={{ ['--hover-color' as string]: settings.general.primaryColor }}
              onMouseEnter={e => {
                e.currentTarget.style.borderColor = settings.general.primaryColor;
              }}
              onMouseLeave={e => {
                e.currentTarget.style.borderColor = '';
              }}
            >
              <Receipt className="w-4 h-4 shrink-0" style={{ color: settings.general.primaryColor }} />
              <span className="text-xs font-mono font-medium text-gray-700 group-hover:text-gray-900">{receipt.receiptNo}</span>
              {online && server.payments[receipt.id] && (
                server.payments[receipt.id].status === 'paid'
                  ? <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded">Paid</span>
                  : <span className="text-[11px] font-medium text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded tabular-nums">
                      Due {money(server.payments[receipt.id].balance)}
                    </span>
              )}
            </button>
          ))}

          {receipts.length === 0 && (
            <p className="text-sm text-gray-400 py-2">No saved receipts yet.</p>
          )}
        </div>

        {receipts.length > 4 && (
          <button
            onClick={() => scroll('right')}
            className="absolute right-0 top-1/2 -translate-y-1/2 z-10 w-7 h-7 flex items-center justify-center bg-white border border-gray-200 rounded-full shadow-sm hover:bg-gray-50"
          >
            <ChevronRight className="w-3.5 h-3.5 text-gray-600" />
          </button>
        )}
      </div>

      {online && server.summary && server.summary.receipts > 0 && (
        <p className="text-xs text-gray-600 mt-3 tabular-nums">
          Billed {money(server.summary.billed)} · Received {money(server.summary.received)} ·{' '}
          <span className="font-medium text-gray-900">Outstanding {money(server.summary.outstanding)}</span>
          {server.summary.receiptsWithBalance > 0 && ` on ${server.summary.receiptsWithBalance} receipt${server.summary.receiptsWithBalance === 1 ? '' : 's'}`}
        </p>
      )}
      <SyncLine />
    </div>
  );
}

/** Honest save status: says where receipts actually live right now. */
function SyncLine() {
  const server = useServer();
  if (!server.enabled) {
    return <p className="text-xs text-gray-400 mt-3">Saved in this browser only. Use Settings → Data &amp; Backup to export a copy.</p>;
  }
  if (server.authStatus === 'checking' || server.authStatus === 'unreachable') {
    return (
      <p className="text-xs text-gray-500 mt-3 flex items-center gap-1.5">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 inline-block animate-pulse" />
        Connecting to the server… after a quiet spell this can take up to a minute. You can keep working; saves will sync.
      </p>
    );
  }
  if (server.authStatus !== 'signed_in') {
    return (
      <p className="text-xs text-gray-400 mt-3 flex items-center gap-1.5">
        <span className="w-1.5 h-1.5 rounded-full bg-gray-400 inline-block" />
        Working offline. Saved on this device only.
        <button onClick={server.retryConnection} className="underline hover:text-gray-600">Connect</button>
      </p>
    );
  }
  if (server.syncStatus === 'error') {
    return (
      <p className="text-xs text-gray-500 mt-3 flex items-center gap-1.5">
        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 inline-block" />
        Not synced yet: {server.syncError} Retrying automatically.
      </p>
    );
  }
  return (
    <p className="text-xs text-gray-400 mt-3 flex items-center gap-1.5">
      <span className={`w-1.5 h-1.5 rounded-full inline-block ${server.syncStatus === 'syncing' ? 'bg-amber-500' : 'bg-emerald-500'}`} />
      {server.syncStatus === 'syncing' ? 'Saving to server…' : <span className="text-emerald-600">Saved to server</span>}
    </p>
  );
}

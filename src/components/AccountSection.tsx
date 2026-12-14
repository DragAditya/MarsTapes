import { useState } from 'react';
import { LogOut, KeyRound, Loader2 } from 'lucide-react';
import { useApp } from '@/store/AppContext';
import { useServer } from '@/store/ServerContext';
import { api, ApiError } from '@/lib/api';

/** Server account controls, shown in Settings → Security when the backend is on. */
export function AccountSection() {
  const { state, dispatch } = useApp();
  const server = useServer();
  const color = state.settings.general.primaryColor;
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  if (!server.enabled) return null;
  const toast = (message: string, type: 'success' | 'error' | 'info') => dispatch({ type: 'ADD_TOAST', payload: { message, type } });

  if (server.authStatus !== 'signed_in') {
    return (
      <div className="p-4 border border-gray-200 rounded-xl flex items-center justify-between gap-3">
        <p className="text-sm text-gray-600">Not signed in. Receipts are only on this device.</p>
        <button onClick={server.retryConnection} className="px-3 h-9 text-sm font-medium text-white rounded-lg" style={{ backgroundColor: color }}>
          Sign in
        </button>
      </div>
    );
  }

  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next.length < 10) { toast('New password must be at least 10 characters', 'error'); return; }
    if (next !== confirm) { toast('New passwords do not match', 'error'); return; }
    setBusy(true);
    try {
      await api.changePassword(current, next);
      toast('Password changed. Other devices have been signed out.', 'success');
      setCurrent(''); setNext(''); setConfirm(''); setOpen(false);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not change password', 'error');
    } finally {
      setBusy(false);
    }
  };

  const input = 'w-full h-10 px-3 border border-gray-200 rounded-lg text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-0';
  const ring = { ['--tw-ring-color' as string]: color + '40' };

  return (
    <div className="p-4 border border-gray-200 rounded-xl space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-800">Server account</p>
          <p className="text-xs text-gray-500 truncate">Signed in as {server.email}</p>
        </div>
        <button onClick={() => void server.logout()}
          className="flex items-center gap-1.5 px-3 h-9 text-sm text-gray-700 border border-gray-200 rounded-lg hover:bg-gray-50">
          <LogOut className="w-3.5 h-3.5" /> Sign out
        </button>
      </div>
      {!open ? (
        <button onClick={() => setOpen(true)} className="flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900">
          <KeyRound className="w-3.5 h-3.5" /> Change password
        </button>
      ) : (
        <form onSubmit={change} className="space-y-2">
          <input type="password" autoComplete="current-password" placeholder="Current password" maxLength={200}
            value={current} onChange={e => setCurrent(e.target.value)} className={input} style={ring} />
          <input type="password" autoComplete="new-password" placeholder="New password (at least 10 characters)" maxLength={200}
            value={next} onChange={e => setNext(e.target.value)} className={input} style={ring} />
          <input type="password" autoComplete="new-password" placeholder="Repeat new password" maxLength={200}
            value={confirm} onChange={e => setConfirm(e.target.value)} className={input} style={ring} />
          <div className="flex gap-2">
            <button type="submit" disabled={busy || !current || !next}
              className="flex-1 h-10 text-sm font-medium text-white rounded-lg disabled:opacity-50 flex items-center justify-center gap-2"
              style={{ backgroundColor: color }}>
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} Update password
            </button>
            <button type="button" onClick={() => setOpen(false)} className="px-4 h-10 text-sm text-gray-600 rounded-lg hover:bg-gray-100">Cancel</button>
          </div>
          <p className="text-xs text-gray-500">This signs out every other device.</p>
        </form>
      )}
    </div>
  );
}

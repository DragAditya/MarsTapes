/**
 * Connects the app to the MarsTapes server without changing how the app works.
 *
 * The app keeps saving to its own state/localStorage exactly as before. This
 * provider watches the saved receipts list and copies changes to the server.
 *
 * Sync is a 3-way merge. We remember a fingerprint of every receipt as it was
 * last synced ("baseline", kept in localStorage). On sign-in:
 *   - local change since baseline  → upload it (edits made while offline survive)
 *   - deleted locally since baseline → delete on server
 *   - on server but deleted there   → drop locally (doesn't come back)
 *   - only in this browser          → one-time import
 *   - otherwise                     → server copy wins
 */
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useApp } from '@/store/AppContext';
import type { Receipt } from '@/types';
import {
  api, ApiError, BACKEND_ENABLED, fingerprint, toLocalReceipt,
  type PaymentStatus, type ServerReceipt, type Summary,
} from '@/lib/api';

type AuthStatus = 'checking' | 'signed_out' | 'signed_in' | 'unreachable' | 'offline';
type SyncStatus = 'idle' | 'syncing' | 'error';

interface ServerContextValue {
  enabled: boolean;
  authStatus: AuthStatus;
  email: string | null;
  syncStatus: SyncStatus;
  syncError: string | null;
  /** Payment status per receipt id, for receipts the server has. */
  payments: Record<string, PaymentStatus>;
  summary: Summary | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  retryConnection: () => void;
  continueOffline: () => void;
  /** Call after a payment change so badges/summary update. */
  applyServerReceipt: (r: ServerReceipt) => void;
  refreshSummary: () => void;
  isSynced: (receipt: Receipt) => boolean;
}

const ServerContext = createContext<ServerContextValue | null>(null);

const BASELINE_KEY = 'marstapes_sync_baseline';
type Baseline = Record<string, string>; // receipt id → fingerprint at last sync

function loadBaseline(): Baseline {
  try { return JSON.parse(localStorage.getItem(BASELINE_KEY) || '{}') ?? {}; } catch { return {}; }
}
function saveBaseline(b: Baseline) {
  localStorage.setItem(BASELINE_KEY, JSON.stringify(b));
}

export function ServerProvider({ children }: { children: React.ReactNode }) {
  const { state, dispatch } = useApp();
  const [authStatus, setAuthStatus] = useState<AuthStatus>(BACKEND_ENABLED ? 'checking' : 'offline');
  const [email, setEmail] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [payments, setPayments] = useState<Record<string, PaymentStatus>>({});
  const [summary, setSummary] = useState<Summary | null>(null);
  const [ready, setReady] = useState(false); // initial merge done
  const [baselineVersion, setBaselineVersion] = useState(0);

  const baseline = useRef<Baseline>(loadBaseline());
  const receiptsRef = useRef(state.receipts);
  receiptsRef.current = state.receipts;
  const running = useRef(false);
  const rerun = useRef(false);
  const retryTimer = useRef<number | undefined>(undefined);
  // Receipts the server refused (e.g. duplicate number). Not retried until they change.
  const rejected = useRef<Record<string, string>>({});

  const toast = useCallback((message: string, type: 'success' | 'error' | 'info') => {
    dispatch({ type: 'ADD_TOAST', payload: { message, type } });
  }, [dispatch]);

  const setBaselineEntry = (id: string, fp: string | null) => {
    if (fp === null) delete baseline.current[id];
    else baseline.current[id] = fp;
    saveBaseline(baseline.current);
  };

  const handleAuthLoss = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      setAuthStatus('signed_out');
      setReady(false);
      return true;
    }
    return false;
  }, []);

  const refreshSummary = useCallback(() => {
    api.summary().then(setSummary).catch(() => { /* non-critical */ });
  }, []);

  const applyServerReceipt = useCallback((r: ServerReceipt) => {
    setPayments(p => ({ ...p, [r.id]: r.payment }));
  }, []);

  // ─── Initial merge after sign-in ───

  const initialSync = useCallback(async () => {
    setSyncStatus('syncing');
    try {
      const local = receiptsRef.current;
      const base = baseline.current;
      let server = (await api.listReceipts()).receipts;
      const serverIds = new Set(server.map(r => r.id));
      const localIds = new Set(local.map(r => r.id));

      // Deleted in this browser since the last sync → delete on server too.
      for (const id of Object.keys(base)) {
        if (!localIds.has(id) && serverIds.has(id)) await api.deleteReceipt(id);
        if (!localIds.has(id)) delete base[id];
      }
      // Changed in this browser since the last sync → upload.
      for (const r of local) {
        if (serverIds.has(r.id) && base[r.id] && base[r.id] !== fingerprint(r)) {
          try { await api.saveReceipt(r); } catch (e) {
            if (e instanceof ApiError && e.status === 409) toast(`${r.receiptNo}: ${e.message}`, 'error');
            else throw e;
          }
        }
      }
      // Never synced → one-time import. (Receipts in the baseline but missing from
      // the server were deleted there, so they are not uploaded again.)
      const neverSynced = local.filter(r => !serverIds.has(r.id) && !base[r.id]);
      const keepLocal: Receipt[] = [];
      if (neverSynced.length) {
        const res = await api.importReceipts(neverSynced);
        if (res.imported) toast(`Uploaded ${res.imported} receipt${res.imported === 1 ? '' : 's'} from this device to the server`, 'success');
        for (const s of res.skipped) {
          const r = neverSynced.find(x => x.id === s.id);
          if (r) { keepLocal.push(r); rejected.current[r.id] = fingerprint(r); }
        }
        if (res.skipped.length) {
          toast(`${res.skipped.length} receipt(s) not uploaded: number already used (${res.skipped.map(s => s.receiptNo).join(', ')}). Change the number and save again.`, 'error');
        }
      }

      server = (await api.listReceipts()).receipts;
      const merged = [...server.map(toLocalReceipt), ...keepLocal];
      const nextBaseline: Baseline = {};
      const nextPayments: Record<string, PaymentStatus> = {};
      for (const r of server) {
        nextBaseline[r.id] = fingerprint(toLocalReceipt(r));
        nextPayments[r.id] = r.payment;
      }
      baseline.current = nextBaseline;
      saveBaseline(nextBaseline);
      setPayments(nextPayments);
      receiptsRef.current = merged;
      dispatch({ type: 'IMPORT_RECEIPTS', payload: merged });
      setReady(true);
      setSyncStatus('idle');
      setSyncError(null);
      refreshSummary();
    } catch (err) {
      if (handleAuthLoss(err)) return;
      setSyncStatus('error');
      setSyncError(err instanceof Error ? err.message : 'Sync failed');
      window.clearTimeout(retryTimer.current);
      retryTimer.current = window.setTimeout(() => { void initialSync(); }, 15_000);
    }
  }, [dispatch, handleAuthLoss, refreshSummary, toast]);

  // ─── Ongoing sync: push saves and deletes as they happen ───

  const syncChanges = useCallback(async () => {
    if (running.current) { rerun.current = true; return; }
    running.current = true;
    let changed = false;
    try {
      do {
        rerun.current = false;
        const local = receiptsRef.current;
        const localIds = new Set(local.map(r => r.id));
        const toSave = local.filter(r => {
          const fp = fingerprint(r);
          return baseline.current[r.id] !== fp && rejected.current[r.id] !== fp;
        });
        const toDelete = Object.keys(baseline.current).filter(id => !localIds.has(id));
        if (!toSave.length && !toDelete.length) break;
        setSyncStatus('syncing');

        for (const r of toSave) {
          const fp = fingerprint(r);
          try {
            const { receipt } = await api.saveReceipt(r);
            delete rejected.current[r.id];
            setBaselineEntry(r.id, fp);
            applyServerReceipt(receipt);
            changed = true;
          } catch (e) {
            // 4xx = the server said no (duplicate number, total below paid…). Don't hammer it.
            if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429) {
              rejected.current[r.id] = fp;
              toast(`${r.receiptNo} saved on this device only: ${e.message}`, 'error');
            } else throw e;
          }
        }
        for (const id of toDelete) {
          await api.deleteReceipt(id);
          setBaselineEntry(id, null);
          setPayments(p => { const n = { ...p }; delete n[id]; return n; });
          changed = true;
        }
      } while (rerun.current);
      setSyncStatus('idle');
      setSyncError(null);
      if (changed) { refreshSummary(); setBaselineVersion(v => v + 1); }
    } catch (err) {
      if (!handleAuthLoss(err)) {
        setSyncStatus('error');
        setSyncError(err instanceof Error ? err.message : 'Sync failed');
        window.clearTimeout(retryTimer.current);
        retryTimer.current = window.setTimeout(() => { void syncChanges(); }, 15_000);
      }
    } finally {
      running.current = false;
    }
  }, [applyServerReceipt, handleAuthLoss, refreshSummary, toast]);

  useEffect(() => {
    if (authStatus !== 'signed_in' || !ready) return;
    const t = window.setTimeout(() => { void syncChanges(); }, 400);
    return () => window.clearTimeout(t);
  }, [state.receipts, authStatus, ready, syncChanges]);

  useEffect(() => {
    if (authStatus !== 'signed_in') return;
    const onOnline = () => { void (ready ? syncChanges() : initialSync()); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [authStatus, ready, syncChanges, initialSync]);

  useEffect(() => () => window.clearTimeout(retryTimer.current), []);

  // ─── Auth ───

  const checkSession = useCallback(() => {
    if (!BACKEND_ENABLED) return;
    // Only show "checking" the first time; retries keep the current status so the UI doesn't flicker.
    setAuthStatus(s => (s === 'unreachable' ? s : 'checking'));
    api.me()
      .then(r => { setEmail(r.user.email); setAuthStatus('signed_in'); })
      .catch(err => setAuthStatus(err instanceof ApiError && err.status === 401 ? 'signed_out' : 'unreachable'));
  }, []);

  useEffect(() => { checkSession(); }, [checkSession]);

  // A free-plan server sleeps when idle and takes up to a minute to wake. Keep
  // trying quietly in the background; the app stays usable meanwhile.
  useEffect(() => {
    if (authStatus !== 'unreachable') return;
    const t = window.setTimeout(checkSession, 10_000);
    const onOnline = () => checkSession();
    window.addEventListener('online', onOnline);
    return () => { window.clearTimeout(t); window.removeEventListener('online', onOnline); };
  }, [authStatus, checkSession]);

  useEffect(() => {
    if (authStatus === 'signed_in' && !ready) void initialSync();
  }, [authStatus, ready, initialSync]);

  const login = useCallback(async (e: string, password: string) => {
    const r = await api.login(e, password);
    setEmail(r.user.email);
    setAuthStatus('signed_in');
  }, []);

  const logout = useCallback(async () => {
    try { await api.logout(); } catch { /* signing out locally anyway */ }
    setEmail(null);
    setReady(false);
    setPayments({});
    setSummary(null);
    setAuthStatus('signed_out');
  }, []);

  const isSynced = useCallback((r: Receipt) => {
    void baselineVersion; // re-evaluate after each sync
    return baseline.current[r.id] === fingerprint(r);
  }, [baselineVersion]);

  const value: ServerContextValue = {
    enabled: BACKEND_ENABLED,
    authStatus, email, syncStatus, syncError, payments, summary,
    login, logout,
    retryConnection: checkSession,
    continueOffline: () => setAuthStatus('offline'),
    applyServerReceipt, refreshSummary, isSynced,
  };

  return <ServerContext.Provider value={value}>{children}</ServerContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useServer() {
  const ctx = useContext(ServerContext);
  if (!ctx) throw new Error('useServer must be used within ServerProvider');
  return ctx;
}

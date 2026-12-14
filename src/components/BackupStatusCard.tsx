import { useCallback, useEffect, useState } from 'react';
import { CloudUpload, Loader2 } from 'lucide-react';
import { useApp } from '@/store/AppContext';
import { useServer } from '@/store/ServerContext';
import { api, ApiError, type BackupStatus } from '@/lib/api';

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} days ago`;
}

/** Settings → Data & Backup: where the server's off-site copies are, and whether they're working. */
export function BackupStatusCard() {
  const { state, dispatch } = useApp();
  const server = useServer();
  const color = state.settings.general.primaryColor;
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signedIn = server.enabled && server.authStatus === 'signed_in';

  const load = useCallback(() => {
    api.backupStatus().then(s => { setStatus(s); setError(null); })
      .catch(e => setError(e instanceof Error ? e.message : 'Could not load backup status'));
  }, []);

  useEffect(() => { if (signedIn) load(); }, [signedIn, load]);

  if (!signedIn) return null;

  const runNow = async () => {
    setBusy(true);
    try {
      const r = await api.runBackup();
      setStatus(r.status);
      const failed = r.results.filter(x => !x.ok);
      dispatch({
        type: 'ADD_TOAST',
        payload: failed.length
          ? { message: `Backup failed on ${failed.map(f => f.destination === 'gdrive' ? 'Google Drive' : 'S3').join(', ')}. The others worked.`, type: 'error' }
          : { message: 'Backed up to every destination', type: 'success' },
      });
    } catch (e) {
      dispatch({ type: 'ADD_TOAST', payload: { message: e instanceof ApiError ? e.message : 'Backup failed', type: 'error' } });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-4 border border-gray-200 rounded-xl space-y-3">
      <div className="flex items-center gap-2">
        <CloudUpload className="w-4 h-4 text-gray-500" />
        <span className="text-sm font-medium text-gray-800">Off-site backups</span>
      </div>

      {error && <p className="text-xs text-red-600">{error}</p>}
      {!status && !error && <p className="text-xs text-gray-400">Loading…</p>}

      {status && !status.enabled && (
        <p className="text-xs text-gray-500 leading-relaxed">
          Not set up. The server only has the copy in its own database. Add Google Drive and/or S3 storage
          on the server (see server/README.md) so a second copy exists somewhere else.
        </p>
      )}

      {status?.enabled && (
        <>
          <ul className="space-y-2">
            {status.destinations.map(d => {
              const ok = d.lastAttemptOk !== false;
              return (
                <li key={d.id} className="flex items-start gap-2 text-sm">
                  <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${d.lastSuccessAt && ok ? 'bg-emerald-500' : d.lastSuccessAt ? 'bg-amber-500' : 'bg-red-500'}`} />
                  <div className="min-w-0">
                    <p className="text-gray-800">{d.label}</p>
                    <p className="text-xs text-gray-500">Last backup: {ago(d.lastSuccessAt)}</p>
                    {!ok && d.lastError && <p className="text-xs text-red-600 break-words">Last try failed: {d.lastError}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-gray-500 leading-relaxed">
            Encrypted copies go to each place separately, so if one fails the others still have your data.
            Runs a few minutes after changes and at least every {status.everyHours} h.
            {status.pendingChanges && ' Recent changes are waiting to be backed up.'}
          </p>
          <button onClick={runNow} disabled={busy || status.running}
            className="w-full h-10 text-sm font-medium text-white rounded-lg disabled:opacity-50 flex items-center justify-center gap-2"
            style={{ backgroundColor: color }}>
            {(busy || status.running) && <Loader2 className="w-4 h-4 animate-spin" />}
            Back up now
          </button>
        </>
      )}
    </div>
  );
}

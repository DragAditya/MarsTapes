export interface StoredBackup {
  id: string;        // what download/remove take (S3 key or Drive file id)
  name: string;
  createdAt: string; // ISO
  size: number;
}

export interface Destination {
  id: 's3' | 'gdrive';
  label: string;
  upload(name: string, data: Buffer): Promise<void>;
  /** Newest first. */
  list(): Promise<StoredBackup[]>;
  download(id: string): Promise<Buffer>;
  remove(id: string): Promise<void>;
}

export const BACKUP_NAME_RE = /^marstapes-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.mtb$/;

export function backupName(date = new Date()): string {
  // e.g. marstapes-backup-2026-12-14T05-30-00-123Z.mtb (sorts by time as text)
  return `marstapes-backup-${date.toISOString().slice(0, 23).replace(/[:.]/g, '-')}Z.mtb`;
}

/** Network calls to storage providers get a hard timeout so a hung provider can't stall backups. */
export function timeoutSignal(ms = 60_000) {
  return AbortSignal.timeout(ms);
}

export async function failIfNotOk(res: Response, what: string) {
  if (res.ok) return;
  let detail = '';
  try { detail = (await res.text()).slice(0, 300).replace(/\s+/g, ' '); } catch { /* ignore */ }
  throw new Error(`${what} failed: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`);
}

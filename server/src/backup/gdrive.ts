import { randomBytes } from 'node:crypto';
import { BACKUP_NAME_RE, failIfNotOk, timeoutSignal, type Destination, type StoredBackup } from './types.js';

export interface DriveOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  folderName: string;
  /** Only for tests: point at a fake Google. */
  tokenUrl?: string;
  apiBase?: string;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

/**
 * Google Drive of the account that authorised the app. Uses the drive.file
 * scope, so the server can only see files it created itself, nothing else
 * in your Drive.
 */
export function driveDestination(o: DriveOptions): Destination {
  const tokenUrl = o.tokenUrl ?? 'https://oauth2.googleapis.com/token';
  const api = o.apiBase ?? 'https://www.googleapis.com';
  let cached: { token: string; expires: number } | null = null;
  let folderId: string | null = null;

  async function accessToken(): Promise<string> {
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: o.clientId, client_secret: o.clientSecret,
        refresh_token: o.refreshToken, grant_type: 'refresh_token',
      }),
      signal: timeoutSignal(30_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      // invalid_grant = token revoked/expired; the fix is to run google-auth again.
      const hint = body.includes('invalid_grant') ? ' (refresh token expired or revoked: run npm run google-auth again)' : '';
      throw new Error(`Google sign-in failed: HTTP ${res.status}${hint}`);
    }
    const data = await res.json() as { access_token: string; expires_in: number };
    cached = { token: data.access_token, expires: Date.now() + data.expires_in * 1000 };
    return cached.token;
  }

  async function g(path: string, init: RequestInit = {}, what = 'Google Drive'): Promise<Response> {
    const res = await fetch(`${api}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await accessToken()}` },
      signal: init.signal ?? timeoutSignal(),
    });
    await failIfNotOk(res, what);
    return res;
  }

  const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  async function folder(): Promise<string> {
    if (folderId) return folderId;
    const query = `name = '${q(o.folderName)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const found = await (await g(`/drive/v3/files?${new URLSearchParams({ q: query, fields: 'files(id)', spaces: 'drive' })}`, {}, 'Drive folder lookup'))
      .json() as { files: { id: string }[] };
    if (found.files[0]) return (folderId = found.files[0].id);
    const created = await (await g('/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: o.folderName, mimeType: FOLDER_MIME }),
    }, 'Drive folder create')).json() as { id: string };
    return (folderId = created.id);
  }

  return {
    id: 'gdrive',
    label: 'Google Drive',

    async upload(name, data) {
      const parent = await folder();
      const boundary = `mtb_${randomBytes(12).toString('hex')}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n`),
        Buffer.from(JSON.stringify({ name, parents: [parent], mimeType: 'application/octet-stream' })),
        Buffer.from(`\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      await g('/upload/drive/v3/files?uploadType=multipart&fields=id', {
        method: 'POST',
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body: new Uint8Array(body),
        signal: timeoutSignal(120_000),
      }, 'Drive upload');
    },

    async list() {
      const parent = await folder();
      const out: StoredBackup[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({
          q: `'${q(parent)}' in parents and trashed = false`,
          fields: 'nextPageToken, files(id, name, createdTime, size)',
          pageSize: '1000',
          orderBy: 'name desc',
        });
        if (pageToken) params.set('pageToken', pageToken);
        const data = await (await g(`/drive/v3/files?${params}`, {}, 'Drive list')).json() as {
          nextPageToken?: string; files: { id: string; name: string; createdTime: string; size?: string }[];
        };
        for (const f of data.files) {
          if (BACKUP_NAME_RE.test(f.name)) out.push({ id: f.id, name: f.name, createdAt: f.createdTime, size: Number(f.size ?? 0) });
        }
        pageToken = data.nextPageToken;
      } while (pageToken);
      return out.sort((a, b) => b.name.localeCompare(a.name));
    },

    async download(id) {
      const res = await g(`/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { signal: timeoutSignal(120_000) }, 'Drive download');
      return Buffer.from(await res.arrayBuffer());
    },

    async remove(id) {
      await g(`/drive/v3/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, 'Drive delete');
    },
  };
}

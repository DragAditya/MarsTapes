import { AwsClient } from 'aws4fetch';
import { BACKUP_NAME_RE, failIfNotOk, timeoutSignal, type Destination, type StoredBackup } from './types.js';

export interface S3Options {
  endpoint: string;   // e.g. https://<account>.r2.cloudflarestorage.com
  region: string;     // 'auto' for R2
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
}

const xmlUnescape = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** S3-compatible storage, path-style URLs, signed with AWS SigV4. */
export function s3Destination(o: S3Options): Destination {
  const aws = new AwsClient({
    accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, service: 's3', region: o.region,
  });
  const base = `${o.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(o.bucket)}`;
  const objectUrl = (key: string) => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const prefix = o.prefix.replace(/^\/+/, '');

  return {
    id: 's3',
    label: `S3 (${o.bucket})`,

    async upload(name, data) {
      const res = await aws.fetch(objectUrl(prefix + name), {
        method: 'PUT',
        body: new Uint8Array(data),
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(data.length) },
        signal: timeoutSignal(),
      });
      await failIfNotOk(res, 'S3 upload');
    },

    async list() {
      const out: StoredBackup[] = [];
      let token: string | undefined;
      do {
        const qs = new URLSearchParams({ 'list-type': '2', prefix, 'max-keys': '1000' });
        if (token) qs.set('continuation-token', token);
        const res = await aws.fetch(`${base}?${qs}`, { signal: timeoutSignal() });
        await failIfNotOk(res, 'S3 list');
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = xmlUnescape(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] ?? '');
          const name = key.slice(prefix.length);
          if (!BACKUP_NAME_RE.test(name)) continue; // only ever touch our own files
          out.push({
            id: key,
            name,
            createdAt: /<LastModified>([\s\S]*?)<\/LastModified>/.exec(m[1])?.[1] ?? '',
            size: Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] ?? 0),
          });
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? xmlUnescape(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || undefined
          : undefined;
      } while (token);
      return out.sort((a, b) => b.name.localeCompare(a.name));
    },

    async download(id) {
      const res = await aws.fetch(objectUrl(id), { signal: timeoutSignal(120_000) });
      await failIfNotOk(res, 'S3 download');
      return Buffer.from(await res.arrayBuffer());
    },

    async remove(id) {
      const res = await aws.fetch(objectUrl(id), { method: 'DELETE', signal: timeoutSignal() });
      if (res.status !== 404) await failIfNotOk(res, 'S3 delete');
    },
  };
}

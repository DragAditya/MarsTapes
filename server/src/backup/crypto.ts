import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

// File layout: "MTB1" | 12-byte IV | 16-byte GCM tag | ciphertext(gzip(json))
// AES-256-GCM both hides the data and detects any tampering or corruption.
const MAGIC = Buffer.from('MTB1');

export function parseKey(base64: string | undefined): Buffer {
  const key = base64 ? Buffer.from(base64, 'base64') : Buffer.alloc(0);
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 32 bytes in base64 (openssl rand -base64 32)');
  return key;
}

export function seal(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(gzipSync(plain, { level: 9 })), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

export function open(sealed: Buffer, key: Buffer): Buffer {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(MAGIC)) throw new Error('Not a MarsTapes backup file');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(4, 16));
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(sealed.subarray(16, 32));
  let zipped: Buffer;
  try {
    zipped = Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
  } catch {
    throw new Error('Could not decrypt: wrong BACKUP_ENCRYPTION_KEY, or the file is damaged');
  }
  return gunzipSync(zipped, { maxOutputLength: 512 * 1024 * 1024 });
}

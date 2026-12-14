import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  // The exact origin the app is served from, e.g. https://receipts.example.com
  APP_ORIGIN: z.string().url(),
  // Number of reverse proxies in front of the app (Render/Railway/Nginx = 1).
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  // Folder with the built frontend (vite build output). Optional.
  STATIC_DIR: z.string().optional(),
  // Sign in once per device: the session lasts a year and the year restarts
  // every day it's used. Lower these if more people get access.
  SESSION_DAYS: z.coerce.number().int().min(1).max(400).default(365),
  SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(400).default(365),

  // ─── Off-site backups (all optional; each destination works on its own) ───
  // 32 random bytes, base64. Generate: openssl rand -base64 32
  BACKUP_ENCRYPTION_KEY: z.string().optional(),
  BACKUP_INTERVAL_HOURS: z.coerce.number().min(1).max(168).default(24),
  // Wait this long after the last change before backing up, so a burst of saves = one backup.
  BACKUP_AFTER_CHANGE_MINUTES: z.coerce.number().min(1).max(1440).default(10),
  // How many backups to keep per destination. 0 = never delete old ones.
  BACKUP_KEEP: z.coerce.number().int().min(0).max(10_000).default(60),

  // S3-compatible storage: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO…
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('auto'),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_PREFIX: z.string().default('marstapes-backups/'),

  // Google Drive (your own account, via OAuth refresh token; see README)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  GOOGLE_DRIVE_FOLDER_NAME: z.string().default('MarsTapes backups'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Print which variables are wrong, never their values.
  const problems = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('\n  ');
  console.error(`Invalid server configuration:\n  ${problems}`);
  process.exit(1);
}

export const config = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  appOrigin: new URL(parsed.data.APP_ORIGIN).origin,
};

const d = parsed.data;
const s3Fields = [d.S3_ENDPOINT, d.S3_BUCKET, d.S3_ACCESS_KEY_ID, d.S3_SECRET_ACCESS_KEY];
const googleFields = [d.GOOGLE_CLIENT_ID, d.GOOGLE_CLIENT_SECRET, d.GOOGLE_REFRESH_TOKEN];
const half = (f: unknown[]) => f.some(Boolean) && !f.every(Boolean);
if (half(s3Fields)) { console.error('S3 backup: set all of S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY.'); process.exit(1); }
if (half(googleFields)) { console.error('Google Drive backup: set all of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN.'); process.exit(1); }
const anyDestination = s3Fields.every(Boolean) || googleFields.every(Boolean);
if (anyDestination) {
  const key = d.BACKUP_ENCRYPTION_KEY ? Buffer.from(d.BACKUP_ENCRYPTION_KEY, 'base64') : null;
  if (!key || key.length !== 32) {
    console.error('Backups need BACKUP_ENCRYPTION_KEY: 32 random bytes in base64 (openssl rand -base64 32).');
    process.exit(1);
  }
}
if (d.S3_ENDPOINT && config.isProd && !d.S3_ENDPOINT.startsWith('https://')) {
  console.error('S3_ENDPOINT must use https:// in production.'); process.exit(1);
}

if (config.isProd && !config.appOrigin.startsWith('https://')) {
  console.error('APP_ORIGIN must use https:// in production.');
  process.exit(1);
}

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
  SESSION_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(30).default(7),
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

if (config.isProd && !config.appOrigin.startsWith('https://')) {
  console.error('APP_ORIGIN must use https:// in production.');
  process.exit(1);
}

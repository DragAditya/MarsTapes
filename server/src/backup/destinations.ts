import { s3Destination } from './s3.js';
import { driveDestination } from './gdrive.js';
import type { Destination } from './types.js';

type Env = Record<string, string | undefined>;

/** Builds every destination that is fully configured in the environment. */
export function destinationsFromEnv(env: Env): Destination[] {
  const out: Destination[] = [];
  if (env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY) {
    out.push(s3Destination({
      endpoint: env.S3_ENDPOINT, region: env.S3_REGION || 'auto', bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      prefix: env.S3_PREFIX ?? 'marstapes-backups/',
    }));
  }
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN) {
    const testing = env.NODE_ENV === 'test';
    out.push(driveDestination({
      clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken: env.GOOGLE_REFRESH_TOKEN,
      folderName: env.GOOGLE_DRIVE_FOLDER_NAME || 'MarsTapes backups',
      // Overriding Google's URLs is only allowed in tests.
      tokenUrl: testing ? env.TEST_GOOGLE_TOKEN_URL : undefined,
      apiBase: testing ? env.TEST_GOOGLE_API_BASE : undefined,
    }));
  }
  return out;
}

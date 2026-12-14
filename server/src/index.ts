import { config } from './config.js';
import { createApp } from './app.js';
import { pool } from './db.js';
import { log } from './lib/log.js';
import { flushBackups, startBackups } from './backup/service.js';

if (config.isProd && config.TRUST_PROXY === 0) {
  log.warn('trust_proxy_zero', {
    hint: 'Behind Render/Railway/Nginx set TRUST_PROXY=1, or HTTPS detection and per-IP rate limits will be wrong.',
  });
}

const server = createApp().listen(config.PORT, () => {
  log.info('server_started', { port: config.PORT, env: config.NODE_ENV });
  startBackups();
});

function shutdown(signal: string) {
  log.info('server_stopping', { signal });
  // Hosts usually allow ~30s after SIGTERM: stop taking requests, push any
  // un-backed-up changes off-site, then close the database.
  server.close();
  flushBackups(20_000)
    .finally(() => pool.end())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 28_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

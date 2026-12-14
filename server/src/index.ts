import { config } from './config.js';
import { createApp } from './app.js';
import { pool } from './db.js';
import { log } from './lib/log.js';

if (config.isProd && config.TRUST_PROXY === 0) {
  log.warn('trust_proxy_zero', {
    hint: 'Behind Render/Railway/Nginx set TRUST_PROXY=1, or HTTPS detection and per-IP rate limits will be wrong.',
  });
}

const server = createApp().listen(config.PORT, () => {
  log.info('server_started', { port: config.PORT, env: config.NODE_ENV });
});

function shutdown(signal: string) {
  log.info('server_stopping', { signal });
  server.close(() => { pool.end().finally(() => process.exit(0)); });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Writes dist/_redirects at build time from the API_ORIGIN environment variable,
// so the Render address lives in Netlify's settings, not in the code.
//   /api/*  → your Render server (same-origin for the browser: secure cookies just work)
//   /*      → index.html (single-page app)
import fs from 'node:fs';

const api = process.env.API_ORIGIN;
if (process.env.VITE_USE_BACKEND === 'true') {
  if (!api || !/^https:\/\/[a-z0-9.-]+$/i.test(api)) {
    console.error('Set API_ORIGIN in Netlify to your Render URL, e.g. https://marstapes-api.onrender.com (https, no trailing slash).');
    process.exit(1);
  }
}
const lines = [];
if (api) lines.push(`/api/*  ${api}/api/:splat  200!`);
lines.push('/*  /index.html  200');
fs.writeFileSync('dist/_redirects', lines.join('\n') + '\n');
console.log(`dist/_redirects written${api ? ` (API → ${api})` : ' (no API)'}`);

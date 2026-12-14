// One-time: lets the server write backups to YOUR Google Drive.
// Run this on your own computer (it opens a browser sign-in):
//
//   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google-auth
//
// It prints a refresh token. Put it in the server's environment as
// GOOGLE_REFRESH_TOKEN (e.g. Render → Environment). Don't share it or commit it.
//
// Scope is drive.file: the server can only see files it creates itself.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (from a "Desktop app" OAuth client).');
  process.exit(1);
}

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const state = randomBytes(16).toString('hex');

const server = http.createServer();
server.listen(0, '127.0.0.1', () => {
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: 'https://www.googleapis.com/auth/drive.file',
    access_type: 'offline', prompt: 'consent',
    code_challenge: challenge, code_challenge_method: 'S256', state,
  })}`;
  console.log('\nOpen this link, sign in with the Google account that should hold the backups:\n');
  console.log(url + '\n');

  server.on('request', async (req, res) => {
    const params = new URL(req.url ?? '/', redirectUri).searchParams;
    if (!params.get('code') && !params.get('error')) { res.writeHead(404).end(); return; }
    if (params.get('state') !== state || params.get('error')) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Sign-in failed or was cancelled. Check the terminal.');
      console.error(`Failed: ${params.get('error') ?? 'state mismatch'}`);
      server.close(); process.exitCode = 1; return;
    }
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: params.get('code')!, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier,
      }),
    });
    const data = await tokenRes.json() as { refresh_token?: string; error?: string };
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Done. You can close this tab and go back to the terminal.');
    server.close();
    if (!data.refresh_token) { console.error(`No refresh token returned (${data.error ?? 'unknown error'}).`); process.exitCode = 1; return; }
    console.log('Success. Set this on the server as GOOGLE_REFRESH_TOKEN (keep it secret):\n');
    console.log(data.refresh_token + '\n');
  });
});

# MarsTapes server

Stores every receipt, its full edit history, and the payments received against it
(how much, how it was paid, when, and what's still due). Express + PostgreSQL.

The web app keeps working exactly as before. With the server switched on it also:

- asks you to sign in (one owner account),
- uploads receipts that were only saved in the browser, once, on first sign-in,
- copies every save and delete to the server in the background,
- shows a **Payments** box for the open receipt and a *Paid* / *Due ₹…* tag on each saved receipt.

## What gets stored

| Table | What's in it |
| --- | --- |
| `receipts` | Receipt number, date, customer, subtotal, total, total in words. Deleting only sets `deleted_at`; nothing is thrown away. |
| `receipt_items` | Line items of the current version. |
| `receipt_revisions` | A full snapshot every time a receipt is edited, deleted or restored. Append-only. |
| `payments` | Amount, method (`cash`, `upi`, `bank_transfer`, `card`, `cheque`, `other`), date, reference (UPI ref / cheque no.). Wrong entries are **voided**, never deleted. |
| `users`, `sessions` | The owner login. Only scrypt password hashes and SHA-256 hashes of session tokens are stored. |

The server works out every total itself (in whole paise, so there are no rounding errors) and ignores
any totals the browser sends. It refuses:

- a payment bigger than what's left,
- editing a receipt so its total drops below what's already been received,
- two live receipts with the same number.

## Run it locally

Needs Node 20.12+ and PostgreSQL 13+.

1. Create the database and two roles: one that owns the schema, one the app logs in as.

   ```sql
   CREATE ROLE marstapes_owner LOGIN PASSWORD 'pick-one';
   CREATE ROLE marstapes_app   LOGIN PASSWORD 'pick-another';
   CREATE DATABASE marstapes OWNER marstapes_owner;
   ```

2. Configure and install:

   ```bash
   cd server
   cp .env.example .env      # then fill in both database URLs
   npm install
   ```

3. Create the tables, then lock the app role down to only what it needs:

   ```bash
   npm run migrate
   psql "$MIGRATION_DATABASE_URL" -v app_role=marstapes_app -f sql/app-role-grants.sql
   ```

4. Create your login. It asks for the email and password at a hidden prompt:

   ```bash
   npm run create-owner
   ```

5. Start the API (port 4000), and the web app in another terminal:

   ```bash
   npm run dev
   ```

   ```bash
   cd .. && echo "VITE_USE_BACKEND=true" > .env.local && npm run dev
   ```

   Open http://localhost:3000. Vite forwards `/api` to the server, so it stays same-origin.

## Deploy for free (Netlify + Render + Neon)

| Part | Where | Cost | Sleeps? |
| --- | --- | --- | --- |
| Web page | Netlify | free | No, it opens instantly |
| API (`server/`) | Render | free | Yes, after 15 min without visits. Wakes in about a minute. |
| Database | Neon | free | Naps after 5 min idle and wakes on the next query |
| Backups | Google Drive (+ Cloudflare R2 if you like) | free | No |

**What you see when the API is asleep:** the page still opens straight away and you can keep
working. A small "Connecting to the server…" line shows while Render wakes up. Then the sign-in
appears (if needed) and everything syncs. There's no Render "starting" page, because the page
itself comes from Netlify.

### 1. Neon (database)

1. Create a project. Copy the connection string of the default owner role (`neondb_owner`).
   That's `MIGRATION_DATABASE_URL`.
2. Under **Roles**, add a role called `marstapes_app`. Copy its connection string. That's
   `DATABASE_URL`. The server gives this role only the rights it needs, on every start.

### 2. Render (API)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/DragAditya/MarsTapes)

1. Click the button above, or go to **New → Blueprint** and pick this repo. Either way Render reads
   `render.yaml`. If the repo is private, Render asks you to install its GitHub App on it first.
2. Fill in what it asks for:
   - `DATABASE_URL` and `MIGRATION_DATABASE_URL` from Neon;
   - `APP_ORIGIN`: your Netlify address, e.g. `https://marstapes.netlify.app`;
   - the Google values, or leave them empty for now.
3. Once it's live, note the address (e.g. `https://marstapes-api.onrender.com`).
4. Open **Environment** and copy `BACKUP_ENCRYPTION_KEY` (Render generated it) into your password
   manager. You'll need it to restore a backup.
5. Open **Shell** and run `npm run create-owner` to make your login.

### 3. Netlify (web page)

1. In Site configuration → Environment variables, add `API_ORIGIN` = your Render address, with
   no slash at the end.
2. Deploy. `netlify.toml` builds the app and forwards `/api/*` to Render, so for the browser it's
   all one site and the secure login cookie works.

### 4. Backups

Set up Google Drive using the steps under "Backups" below, put the three `GOOGLE_*` values into
Render, then run `npm run backup` once in Render's Shell to check it works.

### Good to know

- **Brand-new browser:** if you save a receipt before the server has woken up, that browser
  numbers it from 001 because it doesn't know the server's numbers yet. If the number is already
  taken, the receipt stays on that device and you're asked to change the number. Easiest habit on a
  new device: wait for "Saved to server" before saving the first receipt.
- **Rate limiting:** Render sees Netlify's servers as the visitor, so the per-IP sign-in limit is
  shared. The per-account lockout still applies, and someone who calls Render directly is limited
  on their own IP.
- **Want it to never sleep later?** Render's smallest paid instance ($7/month on their pricing
  page) doesn't spin down. Change `plan: free` in `render.yaml`. Nothing else changes.

### Alternative: one server for page + API

Build the web app (`VITE_USE_BACKEND=true npm run build`) and set `STATIC_DIR=../dist`. The
Express server then serves both from one address. That suits a paid always-on host, or your own VPS.

## Backups: more than one copy

Postgres is the main copy. On top of that, the server can send an **encrypted** backup to Google
Drive, to S3-compatible storage, or to both. Each destination is handled on its own: if Google is
down or its token has expired, S3 still gets the backup (and the other way round). The failure shows
up in the logs and in **Settings → Data & Backup** in the app.

| | |
| --- | --- |
| What's in it | Every receipt (including deleted ones), all edit history, all payments, and the owner account. Login sessions are left out. |
| Encryption | gzip, then AES-256-GCM with your `BACKUP_ENCRYPTION_KEY`, before anything leaves the server. Google and S3 only ever see scrambled bytes. Any change to a file is detected on restore. |
| When | About 10 minutes after the last change, at least every 24 hours, on startup if one is overdue, and on shutdown if there are unsaved changes. A failed destination is retried after 15 minutes. Settings has a **Back up now** button. |
| How many | The newest 60 per destination (`BACKUP_KEEP`; `0` keeps them all). |

> **Keep `BACKUP_ENCRYPTION_KEY` somewhere outside the server too**, e.g. in a password manager.
> If the server is lost and the key with it, the backups can't be opened by anyone, including you.

On top of the server's copies, every browser you've signed in on keeps its own copy of the
receipts, and Settings → Data & Backup → Export still works.

### S3-compatible storage (Cloudflare R2, Backblaze B2, AWS S3…)

1. Create a **private** bucket.
2. Create an API key that can only reach that bucket, with read, write, list and delete rights.
   Delete is only needed so old backups can be cleaned up.
3. Set `S3_ENDPOINT`, `S3_REGION` (`auto` for R2), `S3_BUCKET`, `S3_ACCESS_KEY_ID` and
   `S3_SECRET_ACCESS_KEY`.
4. Extra safety (optional): turn on bucket versioning or object lock. Then even a stolen key can't
   wipe old backups. If you do, set `BACKUP_KEEP=0` and let the bucket's lifecycle rules expire old files.

### Google Drive (your own account)

1. In Google Cloud Console, create a project and enable the **Google Drive API**.
2. Set up the OAuth consent screen (External) and add the scope `.../auth/drive.file`. That scope
   only lets the app see files it created itself, not the rest of your Drive.
3. **Publish the app** ("In production"). Google's docs say that apps left in "Testing" get refresh
   tokens that expire after 7 days, so backups would stop after a week.
4. Create OAuth credentials of type **Desktop app**.
5. On your own computer, in `server/`, run this and sign in with the Google account that should hold the backups:

   ```bash
   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google-auth
   ```

6. Put the printed `GOOGLE_REFRESH_TOKEN`, plus the client id and secret, into the server's
   environment. Never commit them.

Backups go into a Drive folder called "MarsTapes backups".

### Restore

On the new or repaired server: run `npm run migrate`, set the same `BACKUP_ENCRYPTION_KEY` and the
details of the storage you're restoring from, then:

```bash
npm run restore -- --list                  # what's available, everywhere
npm run restore -- --from s3 --dry-run     # download + decrypt + check, change nothing
npm run restore -- --from s3               # restore newest from S3 into an empty database
npm run restore -- --from gdrive --name marstapes-backup-....mtb --replace
npm run restore -- --file ./downloaded.mtb
```

A restore runs as one transaction: it either fully works or changes nothing. It refuses to
overwrite a database that already has data unless you add `--replace`. After a restore everyone
signs in again. `npm run backup` runs one backup right away, which is handy for testing the setup.

Do a `--dry-run` restore now and then. A backup you've never tested is a hope, not a backup.

## Forgot the password?

There's no email reset: it's a single-owner app with no mail server. Whoever has access to the
server runs this, and every device is signed out:

```bash
npm run reset-password
```

## API

All routes are under `/api`. Anything that changes data needs the header `X-Requested-With: marstapes`.

| Method | Path | |
| --- | --- | --- |
| POST | `/auth/login` | `{ email, password }` → sets the session cookie |
| POST | `/auth/logout` | |
| GET | `/auth/me` | |
| POST | `/auth/password` | `{ currentPassword, newPassword }`. Signs out other devices |
| GET | `/receipts` | All live receipts, each with `payment: { paid, balance, status }` |
| PUT | `/receipts/:id` | Create or update |
| DELETE | `/receipts/:id` | Soft delete |
| POST | `/receipts/import` | `{ receipts: [...] }`. Skips ids the server already knows |
| GET | `/receipts/:id/history` | Every saved version |
| GET | `/receipts/:id/payments` | |
| POST | `/receipts/:id/payments` | `{ amount, method, paidOn: 'YYYY-MM-DD', reference?, note? }` |
| POST | `/payments/:id/void` | `{ reason? }` |
| GET | `/summary` | Billed, received, outstanding, received per method |
| GET | `/backups` | Backup status per destination |
| POST | `/backups/run` | Back up now (6 per hour) |

## Security, in short

- **Passwords:** scrypt (Node's built-in), random salt, at least 10 characters.
- **Sessions:** a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` with the
  `__Host-` prefix in production). Only its hash is stored. You sign in once per device: the session
  lasts 365 days and restarts its year each day it's used (`SESSION_DAYS`, `SESSION_IDLE_DAYS`).
  Changing the password or signing out ends it straight away.
- **Brute force:** at most 10 sign-in attempts per IP per 15 minutes. On top of that, the account
  locks for 1 minute after 5 wrong passwords, doubling each time up to 1 hour. A wrong email and a
  wrong password get the same message and take the same time, so emails can't be guessed.
- **CSRF:** a SameSite=Strict cookie, plus a required custom header, plus an Origin check. There's
  no CORS, so other sites can't read the API either.
- **Database:**
  - every query is parameterised;
  - Row Level Security is forced on all receipt and payment tables;
  - the app role can't drop tables, hard-delete receipts, rewrite history, edit payments or
    create accounts.
- **Input:**
  - every request body is validated with zod, and unknown fields are rejected on payments;
  - bodies are capped at 200 KB (5 MB for the one-time import);
  - there's a general limit of 300 requests a minute per IP.
- **Headers:** helmet sets CSP, HSTS (production), `frame-ancestors 'none'`, nosniff and a
  referrer policy. API responses are `no-store`.
- **Logs:** JSON lines on stdout. Security events are prefixed `security.` (failed logins, lockouts,
  blocked CSRF, password changes, voided payments). Passwords, tokens and request bodies are never logged.

## Tests

The tests run against a real database that has the migrations and grants applied:

```bash
TEST_DATABASE_URL=postgres://marstapes_app:...@localhost/marstapes_test \
TEST_OWNER_DATABASE_URL=postgres://marstapes_owner:...@localhost/marstapes_test \
TEST_RESTORE_DATABASE_URL=postgres://marstapes_owner:...@localhost/marstapes_restore \
TEST_S3_ENDPOINT=http://127.0.0.1:5055 \
npm test
```

The backup tests need an S3-compatible server to talk to. [moto](https://github.com/getmoto/moto)
works (`pip install "moto[server]" && moto_server -p 5055`). Google Drive is replaced by a small
fake inside the test, so the real Google API is not exercised by the tests.

```bash
# api tests only:
npx tsx --test test/api.test.ts
```

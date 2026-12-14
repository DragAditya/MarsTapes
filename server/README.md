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

## Deploy

One Node process serves both the built web app and the API from the same domain. That's what
lets the login cookie be `SameSite=Strict` with no CORS at all.

```bash
VITE_USE_BACKEND=true npm run build            # in the repo root → dist/
cd server && npm ci && npm run build && npm run migrate
```

Production `.env`:

```
NODE_ENV=production
DATABASE_URL=postgres://marstapes_app:...@host:5432/marstapes
MIGRATION_DATABASE_URL=postgres://marstapes_owner:...@host:5432/marstapes
APP_ORIGIN=https://receipts.your-domain.in
TRUST_PROXY=1
STATIC_DIR=../dist
```

Start with `npm start`. It needs HTTPS in front of it (Render, Railway and Fly do this for you;
with Nginx/Caddy terminate TLS there). Plain HTTP requests get redirected to HTTPS and HSTS is on.
If the database is managed, turn on its at-rest encryption and automatic backups.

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

## Security, in short

- **Passwords:** scrypt (Node's built-in), random salt, at least 10 characters.
- **Sessions:** a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` with the
  `__Host-` prefix in production). Only its hash is stored. Sessions expire after 30 days, or after
  7 days of not being used. Changing the password ends every session.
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
npm test
```

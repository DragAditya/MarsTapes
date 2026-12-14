-- MarsTapes: receipts, payment history and owner login.
-- Money is stored as NUMERIC (never float). Totals are computed by the server.

-- gen_random_uuid() is built into PostgreSQL 13+, no extension needed.

-- ─── Auth ───────────────────────────────────────────────────────────────

CREATE TABLE users (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email               TEXT NOT NULL,
  password_hash       TEXT NOT NULL,
  failed_logins       INTEGER NOT NULL DEFAULT 0,
  locked_until        TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_idx ON users (lower(email));

-- Only a SHA-256 hash of the session token is stored, never the token itself.
CREATE TABLE sessions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- ─── Receipts ───────────────────────────────────────────────────────────

CREATE TABLE receipts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT NOT NULL,             -- the id the web app generated
  receipt_no     TEXT NOT NULL,
  receipt_date   TEXT NOT NULL,             -- as typed in the app (format is a user setting)
  customer_name  TEXT NOT NULL DEFAULT '',
  subtotal       NUMERIC(14,2) NOT NULL CHECK (subtotal >= 0),
  grand_total    NUMERIC(14,2) NOT NULL CHECK (grand_total >= 0),
  total_in_words TEXT NOT NULL DEFAULT '',
  client_created_at BIGINT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at     TIMESTAMPTZ,               -- soft delete: history is never thrown away
  version        INTEGER NOT NULL DEFAULT 1,
  UNIQUE (user_id, client_id)
);
-- A receipt number can only be used once among receipts that aren't deleted.
CREATE UNIQUE INDEX receipts_no_live_idx ON receipts (user_id, receipt_no) WHERE deleted_at IS NULL;
CREATE INDEX receipts_user_created_idx ON receipts (user_id, created_at DESC);

CREATE TABLE receipt_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id  UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  client_item_id TEXT NOT NULL,
  particular  TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(12,3) NOT NULL CHECK (qty >= 0),
  unit        TEXT NOT NULL DEFAULT '',
  rate        NUMERIC(14,2) NOT NULL CHECK (rate >= 0),
  amount      NUMERIC(14,2) NOT NULL CHECK (amount >= 0)
);
CREATE INDEX receipt_items_receipt_idx ON receipt_items (receipt_id, position);

-- Every save keeps a full snapshot of what the receipt looked like before it.
CREATE TABLE receipt_revisions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id  UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'restored')),
  snapshot    JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX receipt_revisions_receipt_idx ON receipt_revisions (receipt_id, created_at);

-- ─── Payments ───────────────────────────────────────────────────────────

CREATE TYPE payment_method AS ENUM ('cash', 'upi', 'bank_transfer', 'card', 'cheque', 'other');

CREATE TABLE payments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id  UUID NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method      payment_method NOT NULL,
  paid_on     DATE NOT NULL,
  reference   TEXT NOT NULL DEFAULT '',     -- UPI ref / cheque no. / txn id
  note        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Payments are voided, never deleted, so the history stays honest.
  voided_at   TIMESTAMPTZ,
  void_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX payments_receipt_idx ON payments (receipt_id, paid_on);

-- ─── Row Level Security ─────────────────────────────────────────────────
-- The API sets app.user_id for each transaction. Even if a query forgets a
-- WHERE user_id = ..., Postgres still won't return another user's rows.

ALTER TABLE receipts          ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_items     ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments          ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipts          FORCE ROW LEVEL SECURITY;
ALTER TABLE receipt_items     FORCE ROW LEVEL SECURITY;
ALTER TABLE receipt_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE payments          FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_only ON receipts
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY owner_only ON receipt_items
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY owner_only ON receipt_revisions
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
CREATE POLICY owner_only ON payments
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);

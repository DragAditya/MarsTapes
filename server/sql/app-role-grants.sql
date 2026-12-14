-- Least-privilege grants for the role the API connects as.
-- Run as the database owner after `npm run migrate`:
--   psql "$MIGRATION_DATABASE_URL" -v app_role=marstapes_app -f sql/app-role-grants.sql
--
-- What this enforces at the database level, even if the API had a bug:
--   * receipts can't be hard-deleted (only soft-deleted via deleted_at)
--   * edit history (receipt_revisions) is append-only
--   * payments can't be edited or deleted, only voided
--   * the app role can't create accounts or change the schema

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"app_role";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"app_role";
GRANT USAGE ON TYPE payment_method TO :"app_role";

GRANT SELECT ON users TO :"app_role";
GRANT UPDATE (password_hash, failed_logins, locked_until, password_changed_at) ON users TO :"app_role";

GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO :"app_role";

GRANT SELECT, INSERT ON receipts TO :"app_role";
GRANT UPDATE (receipt_no, receipt_date, customer_name, subtotal, grand_total, total_in_words,
              updated_at, deleted_at, version) ON receipts TO :"app_role";

-- Items are rewritten on each save; the previous version lives in receipt_revisions.
GRANT SELECT, INSERT, DELETE ON receipt_items TO :"app_role";

GRANT SELECT, INSERT ON receipt_revisions TO :"app_role";

GRANT SELECT, INSERT ON payments TO :"app_role";
GRANT UPDATE (voided_at, void_reason) ON payments TO :"app_role";

GRANT SELECT ON schema_migrations TO :"app_role";

-- Backup status log (002_backups.sql)
-- DELETE only so old log rows (90+ days) can be pruned. Backups themselves live off-site.
GRANT SELECT, INSERT, UPDATE, DELETE ON backup_runs TO :"app_role";
GRANT USAGE ON SEQUENCE backup_runs_id_seq TO :"app_role";

-- Record of every backup attempt, per destination, so failures are visible.
CREATE TABLE backup_runs (
  id           BIGSERIAL PRIMARY KEY,
  destination  TEXT NOT NULL,              -- 's3' | 'gdrive'
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  ok           BOOLEAN,
  object_name  TEXT,
  size_bytes   INTEGER,
  error        TEXT
);
CREATE INDEX backup_runs_dest_idx ON backup_runs (destination, started_at DESC);

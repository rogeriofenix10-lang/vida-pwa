CREATE TABLE IF NOT EXISTS iris_sync_records (
  user_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  PRIMARY KEY (user_id, collection, record_id)
);

CREATE INDEX IF NOT EXISTS iris_sync_records_user_collection_updated_idx
  ON iris_sync_records(user_id, collection, updated_at);

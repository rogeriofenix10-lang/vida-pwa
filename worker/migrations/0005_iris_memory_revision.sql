ALTER TABLE iris_memories ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE iris_memories ADD COLUMN deleted_at TEXT;

CREATE INDEX IF NOT EXISTS iris_memories_live_user_updated_idx
  ON iris_memories(user_id, deleted_at, updated_at);

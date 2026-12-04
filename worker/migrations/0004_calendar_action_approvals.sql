CREATE TABLE IF NOT EXISTS iris_calendar_action_approvals (
  approval_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('POST', 'PATCH', 'DELETE')),
  calendar_id TEXT NOT NULL,
  event_id TEXT NOT NULL DEFAULT '',
  payload_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE INDEX IF NOT EXISTS iris_calendar_action_approvals_expiry_idx
  ON iris_calendar_action_approvals(expires_at, consumed_at);

CREATE TABLE IF NOT EXISTS iris_web_search_cache (
  query_hash TEXT PRIMARY KEY,
  query TEXT NOT NULL,
  results_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_iris_web_search_cache_expiry
  ON iris_web_search_cache(expires_at);

CREATE TABLE IF NOT EXISTS iris_web_search_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  month TEXT NOT NULL,
  searches INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_iris_web_search_usage_month
  ON iris_web_search_usage(user_id, month);

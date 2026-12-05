-- Migration 0003: D1-only chunked binary object storage (replaces Cloudflare R2)

CREATE TABLE IF NOT EXISTS d1_objects (
  key TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  custom_metadata TEXT NOT NULL DEFAULT '{}',
  etag TEXT NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS d1_object_chunks (
  object_key TEXT NOT NULL REFERENCES d1_objects(key) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (object_key, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_d1_objects_uploaded ON d1_objects(uploaded_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, name) VALUES
  (7, 'd1_object_storage');

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('photo','video')),
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  width INT,
  height INT,
  color TEXT NOT NULL DEFAULT '#1a1a1a',
  position INT NOT NULL DEFAULT 0,
  visible INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('uploading','processing','ready','failed')),
  error TEXT,
  raw_key TEXT,
  raw_bytes INT NOT NULL DEFAULT 0,
  bytes INT NOT NULL DEFAULT 0,
  paths TEXT,
  captured_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE site (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_addr TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  subject TEXT,
  code TEXT,
  body_preview TEXT,
  received_at TEXT DEFAULT (datetime('now'))
);
-- Admin tools and news. Only new tables and nullable columns, so the running Worker keeps working.
-- blocked_until: NULL = not sanctioned, 0 = banned for good, otherwise suspended until that time.
ALTER TABLE users ADD COLUMN blocked_until INTEGER;
ALTER TABLE users ADD COLUMN blocked_reason TEXT;

-- Settings the admins change without a deploy. A missing key means the default in src/settings.ts.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Who did what. Ids, not names: deleting an account leaves no name behind. Kept 180 days.
CREATE TABLE admin_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  actor_id    INTEGER NOT NULL,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   INTEGER,
  detail      TEXT
);
CREATE INDEX admin_audit_at ON admin_audit(at);

CREATE TABLE news (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  link       TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

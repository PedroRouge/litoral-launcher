-- Anonymous, opt-in error reports sent from the launcher ("Enviar registro"). Only new objects: the Worker
-- that is already deployed keeps working while this runs. No foreign key to users on purpose.
CREATE TABLE reports (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code             TEXT NOT NULL UNIQUE,       -- LR-XXXXXXXX, what the person and the admin quote
  erase_hash       TEXT NOT NULL,              -- SHA-256 of the erase key (the key itself is never stored)
  created_at       INTEGER NOT NULL,
  ip_hash          TEXT,                       -- daily HMAC, only to limit abuse; set to NULL after 2 days
  launcher_version TEXT NOT NULL,
  os               TEXT NOT NULL,
  os_version       TEXT,
  arch             TEXT,
  distro           TEXT,
  session          TEXT,
  pkg              TEXT,
  lang             TEXT NOT NULL,
  kind             TEXT NOT NULL,
  reason           TEXT,
  exit_code        INTEGER,
  mc_version       TEXT,
  client_tag       TEXT,
  gpu              TEXT,
  comment          TEXT,
  body             TEXT NOT NULL,              -- the sections joined, scrubbed
  body_bytes       INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'new',
  note             TEXT
);
CREATE INDEX reports_created ON reports(created_at);
CREATE INDEX reports_ip ON reports(ip_hash, created_at);
CREATE INDEX reports_triage ON reports(status, created_at);

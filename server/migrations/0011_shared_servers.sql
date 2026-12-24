-- Shared servers ("relay"): several friends take turns hosting one world. Only new tables and one
-- nullable column, so launchers that predate them keep working.
-- D1 keeps the manifest (paths and hashes); the bytes are in storage only until everyone has them.
CREATE TABLE shared_servers (
  id             TEXT PRIMARY KEY,
  owner_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  mc_version     TEXT NOT NULL,
  loader         TEXT NOT NULL,
  loader_version TEXT,
  version        INTEGER NOT NULL DEFAULT 0,
  manifest       TEXT,
  size           INTEGER NOT NULL DEFAULT 0,
  lock_user      INTEGER,
  lock_token     TEXT,
  lock_until     INTEGER NOT NULL DEFAULT 0,
  updated_by     INTEGER,
  updated_at     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX shared_servers_owner ON shared_servers(owner_id);

-- have: JSON array of the chunk hashes this person already holds on their PC.
CREATE TABLE shared_members (
  shared_id    TEXT NOT NULL REFERENCES shared_servers(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  have         TEXT NOT NULL DEFAULT '[]',
  have_version INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (shared_id, user_id)
);
CREATE INDEX shared_members_user ON shared_members(user_id);

-- Objects waiting in storage. No foreign key: rows must survive their server so the files can be removed.
CREATE TABLE shared_chunks (
  shared_id  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- 0 while the space is reserved and the bytes are still going up.
  ready      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shared_id, hash)
);
CREATE INDEX shared_chunks_age ON shared_chunks(created_at);

CREATE TABLE shared_egress (
  month   TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  bytes   INTEGER NOT NULL,
  PRIMARY KEY (month, user_id)
);

ALTER TABLE messages ADD COLUMN shared_id TEXT;

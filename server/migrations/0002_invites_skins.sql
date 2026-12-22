ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

CREATE TABLE invites (
  code       TEXT PRIMARY KEY,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by    INTEGER,
  used_at    INTEGER
);

-- One skin per user. The PNG itself lives here (a 64x64 skin is a few KB), keyed publicly by its hash.
CREATE TABLE skins (
  user_id    INTEGER PRIMARY KEY,
  model      TEXT NOT NULL CHECK (model IN ('classic', 'slim')),
  hash       TEXT NOT NULL,
  png        BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX skins_hash ON skins(hash);

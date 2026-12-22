CREATE TABLE users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  last_seen      INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'online',  -- online | away | invisible
  activity       TEXT                              -- free text such as "Playing ATM10", max 40 chars
);

-- Only a SHA-256 of the token is stored, so a leaked database cannot be replayed.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE friendships (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pair_key     TEXT NOT NULL UNIQUE,               -- "<min id>:<max id>": one row per pair
  status       TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
  created_at   INTEGER NOT NULL
);
CREATE INDEX friendships_requester ON friendships(requester_id);
CREATE INDEX friendships_addressee ON friendships(addressee_id);

CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);

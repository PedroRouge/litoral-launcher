-- "Invite with a link": a single-use code that makes whoever redeems it a friend of its creator.
-- Only a SHA-256 of the code is stored. Revoking deletes the row; expired rows go in the daily cleanup.
CREATE TABLE friend_invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash  TEXT NOT NULL UNIQUE,
  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by    INTEGER,
  used_at    INTEGER
);
CREATE INDEX friend_invites_from ON friend_invites(from_id, expires_at);
CREATE INDEX friend_invites_expiry ON friend_invites(expires_at);

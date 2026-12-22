-- Minecraft profile UUID (32 hex chars, no dashes). Random v4, assigned once and never changed.
ALTER TABLE users ADD COLUMN uuid TEXT;
UPDATE users SET uuid =
  lower(hex(randomblob(4))) || lower(hex(randomblob(2))) || '4' || substr(lower(hex(randomblob(2))), 2) ||
  substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || lower(hex(randomblob(6)))
  WHERE uuid IS NULL;
CREATE UNIQUE INDEX users_uuid ON users(uuid);

-- Game access tokens issued by /authserver/*. Only a hash is stored, like web sessions.
CREATE TABLE ygg_tokens (
  token_hash   TEXT PRIMARY KEY,
  client_token TEXT NOT NULL,
  user_id      INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX ygg_tokens_user ON ygg_tokens(user_id);

-- "I am joining this server": written by the client, read once by the game server. Lives ~30 seconds.
CREATE TABLE ygg_joins (
  server_id  TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  ip         TEXT,
  created_at INTEGER NOT NULL
);

-- Chat extras. Only new columns and tables, so launchers that predate them keep working.
ALTER TABLE messages ADD COLUMN reply_to INTEGER;
ALTER TABLE messages ADD COLUMN file_id INTEGER;

-- The bytes live in Supabase Storage; this row says who may read them and when they expire.
CREATE TABLE attachments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER NOT NULL,
  peer_id     INTEGER NOT NULL,
  path        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  duration_ms INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX attachments_owner ON attachments(owner_id);
CREATE INDEX attachments_peer ON attachments(peer_id);
CREATE INDEX attachments_age ON attachments(created_at);

-- pair_key ("<min id>:<max id>") keeps a poll from reading the whole history to find reactions.
CREATE TABLE reactions (
  message_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  emoji      TEXT NOT NULL,
  pair_key   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX reactions_pair ON reactions(pair_key);

CREATE TABLE chat_typing (
  from_id INTEGER NOT NULL,
  to_id   INTEGER NOT NULL,
  until   INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id)
);

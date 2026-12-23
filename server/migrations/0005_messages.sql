-- Chat between friends: short text messages and shared instance recipes. Old messages are swept on send.
CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id    INTEGER NOT NULL,
  to_id      INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'text',
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at    INTEGER
);
CREATE INDEX messages_pair ON messages(from_id, to_id, id);
CREATE INDEX messages_unread ON messages(to_id, read_at);

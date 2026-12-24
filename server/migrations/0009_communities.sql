-- Communities: groups of players with text channels. Only new tables and one nullable column,
-- so launchers that predate them keep working.
CREATE TABLE communities (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX communities_owner ON communities(owner_id);

-- joined_after: the newest message id when the person joined, so old history is not "unread".
CREATE TABLE community_members (
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state        TEXT NOT NULL CHECK (state IN ('invited', 'member')),
  invited_by   INTEGER NOT NULL,
  muted        INTEGER NOT NULL DEFAULT 0,
  joined_after INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (community_id, user_id)
);
CREATE INDEX community_members_user ON community_members(user_id, state);

CREATE TABLE channels (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (community_id, name)
);

CREATE TABLE channel_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'text',
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  reply_to   INTEGER,
  file_id    INTEGER
);
CREATE INDEX channel_messages_channel ON channel_messages(channel_id, id);
CREATE INDEX channel_messages_from ON channel_messages(from_id);
CREATE INDEX channel_messages_age ON channel_messages(created_at);
CREATE INDEX channel_messages_file ON channel_messages(file_id);

CREATE TABLE channel_reads (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  last_id    INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);
CREATE INDEX channel_reads_channel ON channel_reads(channel_id);

CREATE TABLE channel_reactions (
  message_id INTEGER NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji      TEXT NOT NULL,
  channel_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX channel_reactions_channel ON channel_reactions(channel_id);
CREATE INDEX channel_reactions_user ON channel_reactions(user_id);

CREATE TABLE channel_typing (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  until      INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);

-- A file sent to a channel: whoever is a member of it may open it. NULL for files between friends.
ALTER TABLE attachments ADD COLUMN channel_id INTEGER;
CREATE INDEX attachments_channel ON attachments(channel_id);

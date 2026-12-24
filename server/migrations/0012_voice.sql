-- Voice channels of communities, and the relay fallback for calls and channels. Only new tables and one
-- defaulted column: text channels and launchers that predate this keep working.
CREATE TABLE voice_channels (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  -- 1 once the direct connections failed (or the room grew too big): everyone goes through the relay.
  sfu          INTEGER NOT NULL DEFAULT 0,
  -- Part of the relay room's name; raised when someone is expelled so they cannot follow.
  epoch        INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  UNIQUE (community_id, name)
);

-- user_id is the key: one voice channel per person.
CREATE TABLE voice_members (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES voice_channels(id) ON DELETE CASCADE,
  joined_at  INTEGER NOT NULL,
  seen_at    INTEGER NOT NULL,
  -- 1 when their launcher can use the relay; the room only moves there if everyone's can.
  relay      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX voice_members_channel ON voice_members(channel_id);

CREATE TABLE voice_signals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES voice_channels(id) ON DELETE CASCADE,
  from_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('offer', 'answer')),
  body       TEXT NOT NULL
);
CREATE INDEX voice_signals_to ON voice_signals(to_id, id);
CREATE INDEX voice_signals_channel ON voice_signals(channel_id);

ALTER TABLE calls ADD COLUMN sfu INTEGER NOT NULL DEFAULT 0;
ALTER TABLE call_members ADD COLUMN relay INTEGER NOT NULL DEFAULT 0;

INSERT INTO voice_channels (community_id, name, created_at) SELECT id, 'general', created_at FROM communities;

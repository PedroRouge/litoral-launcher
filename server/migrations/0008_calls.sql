-- Voice calls. The audio goes directly between players (WebRTC); the server only says who is in a call
-- and relays one offer and one answer per pair. Rows live for the length of a call.
CREATE TABLE calls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL
);

-- user_id is the key: one call per person, so "busy" cannot be raced.
CREATE TABLE call_members (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  call_id    INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  state      TEXT NOT NULL CHECK (state IN ('ringing', 'joined')),
  invited_by INTEGER NOT NULL,
  rang_at    INTEGER NOT NULL,
  joined_at  INTEGER NOT NULL DEFAULT 0,
  seen_at    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX call_members_call ON call_members(call_id);

CREATE TABLE call_signals (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id INTEGER NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL CHECK (kind IN ('offer', 'answer')),
  body    TEXT NOT NULL
);
CREATE INDEX call_signals_to ON call_signals(to_id, id);
CREATE INDEX call_signals_call ON call_signals(call_id);

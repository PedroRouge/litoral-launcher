-- "Come play in my world": a friend asks another friend to join a world that is open through a tunnel.
-- One pending invite per pair; it replaces the previous one and expires on its own.
CREATE TABLE game_invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id    INTEGER NOT NULL,
  to_id      INTEGER NOT NULL,
  address    TEXT NOT NULL,
  world      TEXT,
  version    TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (from_id, to_id)
);
CREATE INDEX game_invites_to ON game_invites(to_id, expires_at);

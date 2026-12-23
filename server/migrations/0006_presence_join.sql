-- What a player who is hosting offers to friends: the address and the manifest needed to join.
-- One row per host, replaced on every heartbeat and removed by the first one without an offer.
CREATE TABLE presence_join (
  user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  address    TEXT NOT NULL,
  manifest   TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

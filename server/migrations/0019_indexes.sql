-- Indexes for scans that grow with the data. Idempotent (IF NOT EXISTS) and nothing in the code needs them to work:
-- they only make the daily cleanup and the admin counters cheaper, so this can be applied before or after a deploy.
CREATE INDEX IF NOT EXISTS messages_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS users_last_seen ON users(last_seen);
CREATE INDEX IF NOT EXISTS game_invites_expires ON game_invites(expires_at);
CREATE INDEX IF NOT EXISTS reactions_message ON reactions(message_id);

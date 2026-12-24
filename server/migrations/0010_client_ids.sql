-- The launcher's own id for a message: it matches what it shows as "sending" and stops a retry from posting twice.
ALTER TABLE messages ADD COLUMN client_id TEXT;
ALTER TABLE channel_messages ADD COLUMN client_id TEXT;

-- When the channel stopped being empty: the clock shown next to it belongs to the channel, not to a person.
-- Set by the first one to walk into an empty room; NULL only for rooms occupied while this was applied.
ALTER TABLE voice_channels ADD COLUMN active_since INTEGER;

-- An admin reset leaves a temporary password: it expires, it can only be changed, and the owner is told.
ALTER TABLE users ADD COLUMN temp_password_until INTEGER;
ALTER TABLE users ADD COLUMN password_reset_at INTEGER;

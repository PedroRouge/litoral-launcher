-- was_admin: an account that ever held the role. Its password is never reset by another admin,
-- so taking the role away first opens nothing.
ALTER TABLE users ADD COLUMN was_admin INTEGER NOT NULL DEFAULT 0;
UPDATE users SET was_admin = 1 WHERE is_admin = 1
  OR id IN (SELECT target_id FROM admin_audit WHERE action IN ('user.grant_admin', 'user.revoke_admin'));

-- Names and emails of sanctioned accounts that deleted themselves, hashed, until the sanction ends (0 = never).
CREATE TABLE banned_identities (
  hash  TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);

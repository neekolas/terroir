-- Ownership always comes from OWNER_EMAIL. No stored role can confer it.
ALTER TABLE users ADD COLUMN org_role TEXT NOT NULL DEFAULT 'member'
  CHECK (org_role IN ('member', 'admin'));

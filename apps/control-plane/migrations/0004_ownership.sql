-- Existing projects and workspaces retain the managed flag in settings.
-- Other existing objects have no reliable provenance until the next API write.
ALTER TABLE organization_settings ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE variable_sets ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE run_triggers ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE teams ADD COLUMN groups_managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE teams ADD COLUMN members_managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
-- The generated organization root imports this singleton on first install.
UPDATE organization_settings SET managed=1 WHERE EXISTS (SELECT 1 FROM remote_install);

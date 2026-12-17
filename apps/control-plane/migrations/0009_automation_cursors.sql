-- checked tracks drift, run_checked tracks scheduled plans. The old shared
-- cursor remains the initial position until the first independent tick.
ALTER TABLE schedules ADD COLUMN run_checked INTEGER;
ALTER TABLE schedules ADD COLUMN scanned INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER assessment_toggle AFTER UPDATE OF settings ON workspaces
WHEN NEW.assessments_enabled <> OLD.assessments_enabled
BEGIN
  UPDATE schedules SET run_checked=coalesce(run_checked,checked),
    checked=unixepoch(),revision=revision+1 WHERE workspace_id=NEW.id;
END;

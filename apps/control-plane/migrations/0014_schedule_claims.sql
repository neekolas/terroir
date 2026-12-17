-- Keep the admitted policy separate from settings for future slots. The
-- original pending_kind still identifies the operation in each stable run ID.
ALTER TABLE schedules ADD COLUMN pending_revision INTEGER;
ALTER TABLE schedules ADD COLUMN pending_policy TEXT CHECK(pending_policy IN ('manual-check','scheduled','auto-apply'));
UPDATE schedules SET pending_revision=revision, pending_policy=CASE
  WHEN pending_slot GLOB 'manual-*' THEN 'manual-check'
  WHEN pending_kind='scheduled' AND auto_apply THEN 'auto-apply'
  ELSE 'scheduled' END
WHERE pending_slot IS NOT NULL;

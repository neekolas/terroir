-- run_id remains the evidence behind a known drift status. A failed check has
-- its own run and timestamp and must not displace that evidence.
ALTER TABLE schedules ADD COLUMN last_attempt_run_id TEXT;
ALTER TABLE schedules ADD COLUMN drifted_at TEXT;
UPDATE schedules SET last_attempt_run_id=run_id,
  drifted_at=CASE WHEN status='drifted' AND failures=0 THEN last_checked_at END,
  run_id=CASE WHEN status='drifted' AND failures>0 THEN NULL ELSE run_id END;

-- A lease only spans enqueue, never the downstream run. A lost acknowledgement
-- can retry with the same run key. Only the original claim may auto-apply.
ALTER TABLE trigger_queue ADD COLUMN destination_revision INTEGER;
ALTER TABLE trigger_queue ADD COLUMN delivery_id TEXT;
ALTER TABLE trigger_queue ADD COLUMN claimed_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trigger_queue ADD COLUMN failure TEXT;
UPDATE trigger_queue SET delivery_id=lower(hex(randomblob(16))) WHERE attempts>=5;
CREATE INDEX failed_trigger ON trigger_queue(edge,retry) WHERE attempts>=5;
CREATE INDEX trigger_claim ON trigger_queue(claimed_until) WHERE claimed_until>0;

-- Both ends must still exist when a worker hands the delivery to the run.
-- Workspace deletion reserves delete_token before it touches the actor.
CREATE TRIGGER hold_trigger_workspaces BEFORE UPDATE OF delete_token ON workspaces
WHEN NEW.delete_token IS NOT NULL AND EXISTS (
  SELECT 1 FROM trigger_queue q JOIN run_triggers e ON e.id=q.edge
  WHERE q.claimed_until>unixepoch() AND OLD.id IN (e.source,e.destination)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

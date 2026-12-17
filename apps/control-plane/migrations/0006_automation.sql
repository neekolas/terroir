CREATE TABLE schedules (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  cron TEXT NOT NULL DEFAULT '0 3 * * *',
  scheduled_cron TEXT,
  auto_apply INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at TEXT,
  run_id TEXT,
  pending_slot TEXT,
  pending_kind TEXT,
  pending_run TEXT,
  checked INTEGER NOT NULL DEFAULT (unixepoch()),
  revision INTEGER NOT NULL DEFAULT 1
) STRICT;
INSERT INTO schedules(workspace_id) SELECT id FROM workspaces;
CREATE TRIGGER schedule_defaults AFTER INSERT ON workspaces
BEGIN
  INSERT INTO schedules(workspace_id) VALUES(NEW.id);
END;

CREATE TABLE run_triggers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  destination TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created TEXT NOT NULL,
  UNIQUE(source,destination),
  CHECK(source<>destination)
) STRICT;
CREATE INDEX trigger_destination ON run_triggers(destination);
CREATE TABLE trigger_queue (
  edge TEXT NOT NULL REFERENCES run_triggers(id) ON DELETE CASCADE,
  upstream TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(edge,upstream)
) STRICT;

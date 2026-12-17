-- Singleton defaults. The organization name is fixed by deployment.
CREATE TABLE organization_settings (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  execution_mode TEXT NOT NULL CHECK(execution_mode IN ('remote','local')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
INSERT INTO organization_settings(singleton, execution_mode) VALUES(1, 'remote');

-- A directory commit reserves the unique name, changes membership, and
-- publishes the revision to replay into the owning actor in one statement.
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  settings TEXT NOT NULL DEFAULT '{"description":"","tags":[],"managed":false,"mode":null}' CHECK(json_valid(settings)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
INSERT INTO projects(id,name) VALUES('prj-Defau1tProject11','Default Project');

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 1,
  settings TEXT NOT NULL CHECK(json_valid(settings)),
  bootstrap INTEGER GENERATED ALWAYS AS (name='platform-bootstrap') STORED,
  global_remote_state INTEGER GENERATED ALWAYS AS (json_extract(settings,'$.globalRemoteState')) STORED NOT NULL,
  project_remote_state INTEGER GENERATED ALWAYS AS (json_extract(settings,'$.projectRemoteState')) STORED NOT NULL,
  assessments_enabled INTEGER GENERATED ALWAYS AS (json_extract(settings,'$.assessmentsEnabled')) STORED NOT NULL,
  delete_token TEXT,
  safe_delete INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK(NOT (project_remote_state AND global_remote_state)),
  CHECK(NOT (bootstrap AND (project_remote_state OR global_remote_state)))
) STRICT;
CREATE INDEX workspace_project ON workspaces(project_id, name);

CREATE TABLE remote_state_consumers (
  producer_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  consumer_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  CHECK(producer_id <> consumer_id),
  PRIMARY KEY(producer_id,consumer_id)
) STRICT;
CREATE INDEX output_consumer ON remote_state_consumers(consumer_id);

-- No surprise reactivation of a previous list when blanket access is removed.
CREATE TRIGGER reset_output_grants AFTER UPDATE OF settings ON workspaces
WHEN NEW.global_remote_state OR NEW.project_remote_state
BEGIN
  DELETE FROM remote_state_consumers WHERE producer_id = NEW.id;
END;

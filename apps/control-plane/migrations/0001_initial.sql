-- Organization and workspaces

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
-- The API accepts ASCII project names. Lookups ignore case but retain the stored spelling.
CREATE UNIQUE INDEX projects_name_nocase ON projects(name COLLATE NOCASE);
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

-- Identity and authorization

-- Subject is bound once on Access login, including pre-invited email addresses.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  subject TEXT UNIQUE,
  owner INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  groups_json TEXT NOT NULL DEFAULT '[]',
  groups_expiry INTEGER NOT NULL DEFAULT 0,
  assertion_iat INTEGER NOT NULL DEFAULT 0,
  -- Ownership comes from OWNER_EMAIL. No stored role can confer it.
  org_role TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('member', 'admin'))
);
CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  attributes TEXT NOT NULL,
  groups_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE team_memberships (
  team_id TEXT REFERENCES teams ON DELETE CASCADE NOT NULL,
  user_id TEXT REFERENCES users ON DELETE CASCADE NOT NULL,
  PRIMARY KEY(team_id,user_id)
);
CREATE INDEX membership_user ON team_memberships(user_id);

-- A single primary snapshot can resolve both membership and grants after a move.
CREATE TABLE team_grants (
  id TEXT PRIMARY KEY,
  team_id TEXT REFERENCES teams ON DELETE CASCADE NOT NULL,
  project_id TEXT REFERENCES projects ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces ON DELETE CASCADE,
  attributes TEXT NOT NULL,
  CHECK ((workspace_id IS NULL) <> (project_id IS NULL)),
  UNIQUE (team_id,project_id),
  UNIQUE (team_id,workspace_id)
);
CREATE TABLE github_oidc_trust_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces ON DELETE CASCADE,
  policy TEXT NOT NULL,
  revision TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR project_id IS NOT NULL)
);
CREATE TABLE ci_oidc_jti_replay (
  jti TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE INDEX replay_expiry ON ci_oidc_jti_replay(expires);
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('user','organization','team','management','ci')),
  subject TEXT NOT NULL,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  expires INTEGER,
  last_used INTEGER,
  description TEXT,
  metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX token_expiry ON api_tokens(expires);
CREATE INDEX token_subject ON api_tokens(kind,subject);
CREATE UNIQUE INDEX singleton_org_token ON api_tokens(kind) WHERE kind='organization';
CREATE UNIQUE INDEX named_team_tokens ON api_tokens(subject,ifnull(description,'')) WHERE kind='team';
CREATE TABLE bootstrap_revocations (hash TEXT PRIMARY KEY);
CREATE TABLE oauth_authorization_codes (
  hash TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users ON DELETE CASCADE NOT NULL,
  challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX codes_expiry ON oauth_authorization_codes(expires);

-- Variable sets

-- Keep membership and ownership in a single primary transaction. Variable
-- values and their independent revision live only in the owning actor.
CREATE TABLE variable_sets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  parent_project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
  global INTEGER NOT NULL CHECK (global IN (0,1)),
  priority INTEGER NOT NULL CHECK (priority IN (0,1)),
  revision TEXT NOT NULL,
  CHECK (global = 0 OR parent_project_id IS NULL)
) STRICT;

CREATE TABLE variable_set_projects (
  set_id TEXT NOT NULL REFERENCES variable_sets(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (set_id, target_id)
) STRICT;
CREATE INDEX variable_set_projects_by_target ON variable_set_projects(target_id);

CREATE TABLE variable_set_workspaces (
  set_id TEXT NOT NULL REFERENCES variable_sets(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  PRIMARY KEY (set_id, target_id)
) STRICT;
CREATE INDEX variable_set_workspaces_by_target ON variable_set_workspaces(target_id);

-- Check the destination project at commit even if the workspace moved
-- since the caller's authorization check.
CREATE TRIGGER variable_set_workspace_scope
BEFORE INSERT ON variable_set_workspaces
WHEN EXISTS (
  SELECT 1 FROM variable_sets s, workspaces w
  WHERE s.id = NEW.set_id AND w.id = NEW.target_id
    AND (w.delete_token IS NOT NULL OR (s.parent_project_id IS NOT NULL AND
      (s.parent_project_id <> w.project_id OR w.bootstrap)))
)
BEGIN
  SELECT RAISE(ABORT, 'Variable set project mismatch');
END;

CREATE TRIGGER variable_set_move
AFTER UPDATE OF project_id ON workspaces
WHEN OLD.project_id <> NEW.project_id
BEGIN
  DELETE FROM variable_set_workspaces
  WHERE target_id = NEW.id AND set_id IN (
    SELECT id FROM variable_sets WHERE parent_project_id = OLD.project_id
  );
END;

-- Schedules and run triggers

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
  revision INTEGER NOT NULL DEFAULT 1,
  -- Scheduled plans and drift checks advance independently.
  run_checked INTEGER,
  scanned INTEGER NOT NULL DEFAULT 0,
  -- A failed check keeps the previous drift evidence in run_id.
  last_attempt_run_id TEXT,
  drifted_at TEXT,
  -- Edits affect future slots. An admitted slot keeps its policy and revision.
  pending_revision INTEGER,
  pending_policy TEXT CHECK(pending_policy IN ('manual-check','scheduled','auto-apply')),
  -- Both the schedule editor and workspace settings must respect this claim.
  -- Automatic apply holds the policy from claim through terminal completion.
  policy_editable INTEGER GENERATED ALWAYS AS (
    pending_slot IS NULL OR pending_policy='manual-check'
    OR (pending_policy='scheduled' AND pending_run IS NOT NULL)
  ) VIRTUAL
) STRICT;
CREATE TRIGGER schedule_defaults AFTER INSERT ON workspaces
BEGIN
  INSERT INTO schedules(workspace_id) VALUES(NEW.id);
END;
CREATE TRIGGER assessment_toggle AFTER UPDATE OF settings ON workspaces
WHEN NEW.assessments_enabled <> OLD.assessments_enabled
BEGIN
  UPDATE schedules SET run_checked=coalesce(run_checked,checked),
    checked=unixepoch(),failures=CASE WHEN paused THEN failures ELSE 0 END,
    revision=revision+1 WHERE workspace_id=NEW.id AND policy_editable;
  -- Reject the whole workspace edit, including any simultaneous rename or move.
  SELECT RAISE(ABORT, 'Schedule policy in use') WHERE changes()=0;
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

-- A lease covers enqueue. After a lost reply the same claim reuses its run key.
CREATE TABLE trigger_queue (
  edge TEXT NOT NULL REFERENCES run_triggers(id) ON DELETE CASCADE,
  upstream TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry INTEGER NOT NULL DEFAULT 0,
  destination_revision INTEGER,
  delivery_id TEXT,
  claimed_until INTEGER NOT NULL DEFAULT 0,
  failure TEXT,
  PRIMARY KEY(edge,upstream)
) STRICT;
CREATE INDEX failed_trigger ON trigger_queue(edge,retry) WHERE attempts>=5;
CREATE INDEX trigger_claim ON trigger_queue(claimed_until) WHERE claimed_until>0;

-- Workspace deletion reserves delete_token before it touches the actor.
-- That token would revoke automatic approval even if the actor refused deletion.
-- Both ends of a trigger delivery must also survive the handoff to the run.
CREATE TRIGGER hold_automation_workspaces BEFORE UPDATE OF delete_token ON workspaces
WHEN NEW.delete_token IS NOT NULL AND (
  EXISTS (SELECT 1 FROM schedules WHERE workspace_id=OLD.id AND pending_policy='auto-apply')
  OR EXISTS (
    SELECT 1 FROM trigger_queue q JOIN run_triggers e ON e.id=q.edge
    WHERE q.claimed_until>unixepoch() AND OLD.id IN (e.source,e.destination)
  )
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Cloud grants

-- A row with a NULL digest reserves an activation attempt. No credentials
-- or provider targets are stored here. The deployed gateway owns the latter.
CREATE TABLE gateway_grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK(phase IN ('plan','apply')),
  epoch TEXT NOT NULL,
  digest TEXT,
  PRIMARY KEY(workspace_id,phase)
);

-- A grant is approved within one project. Returning a workspace to a
-- previous project must never reactivate its old credentials or probes.
CREATE TRIGGER revoke_on_workspace_move AFTER UPDATE OF project_id ON workspaces
WHEN NEW.project_id <> OLD.project_id
BEGIN
  DELETE FROM gateway_grants WHERE workspace_id=NEW.id;
END;

-- Deployment gate

-- The cursor only advances over a clear prefix while this revision stays enabled.
CREATE TABLE deployment_gate (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL,
  through_id TEXT NOT NULL,
  checked INTEGER NOT NULL
) STRICT;
INSERT INTO deployment_gate VALUES (1, 0, 0, '', 0);

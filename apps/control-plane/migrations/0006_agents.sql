-- Agents connect through MCP and act for one person. They stay off until an
-- admin allows them, also after an upgrade.
ALTER TABLE organization_settings ADD COLUMN agents_enabled INTEGER NOT NULL DEFAULT 0;

-- The person and an admin turn agents off independently, so neither can undo
-- the other's decision.
CREATE TABLE agent_access (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  off INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0
) STRICT;

-- A person's own limits for their agents. A workspace rule replaces the rule of
-- its project. Without a rule there is no access.
CREATE TABLE agent_rules (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  level TEXT NOT NULL CHECK(level IN ('none','view','start','approve')),
  CHECK((workspace_id IS NULL) <> (project_id IS NULL)),
  UNIQUE(user_id,project_id),
  UNIQUE(user_id,workspace_id)
) STRICT;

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

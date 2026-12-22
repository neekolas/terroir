-- The owner trusts a repository with one workspace in one project. After a move
-- the owner has to approve that caller again, also when the workspace returns.
CREATE TRIGGER drop_trust_on_workspace_move AFTER UPDATE OF project_id ON workspaces
WHEN NEW.project_id <> OLD.project_id
BEGIN
  DELETE FROM github_oidc_trust_rules WHERE workspace_id=NEW.id;
END;

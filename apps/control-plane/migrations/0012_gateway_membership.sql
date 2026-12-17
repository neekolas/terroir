-- A grant is approved within one project. Returning a workspace to a
-- previous project must never reactivate its old credentials or probes.
CREATE TRIGGER revoke_on_workspace_move AFTER UPDATE OF project_id ON workspaces
WHEN NEW.project_id <> OLD.project_id
BEGIN
  DELETE FROM gateway_grants WHERE workspace_id=NEW.id;
END;

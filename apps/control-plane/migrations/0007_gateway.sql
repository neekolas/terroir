-- A row with a NULL digest reserves an activation attempt. No credentials
-- or provider targets are stored here. The deployed gateway owns the latter.
CREATE TABLE gateway_grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK(phase IN ('plan','apply')),
  epoch TEXT NOT NULL,
  digest TEXT,
  PRIMARY KEY(workspace_id,phase)
);

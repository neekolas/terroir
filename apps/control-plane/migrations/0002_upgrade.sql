-- The maintenance flag, revision and upgrade pins change in one row update.
-- The last completion lets an operator recover a lost finish response.
ALTER TABLE deployment_gate ADD COLUMN active_upgrade TEXT
  CHECK (active_upgrade IS NULL OR (
    enabled = 1 AND json_valid(active_upgrade)
    AND json_extract(active_upgrade, '$.revision') = revision
    AND json_extract(active_upgrade, '$.phase') IN ('draining','core','configuring','verifying')
  ));
ALTER TABLE deployment_gate ADD COLUMN completed_upgrade TEXT
  CHECK (completed_upgrade IS NULL OR json_valid(completed_upgrade));

-- The bootstrap workspace cannot depend on a gateway that it replaces.
DELETE FROM gateway_grants WHERE workspace_id IN (SELECT id FROM workspaces WHERE bootstrap=1);

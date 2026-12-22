import { visibility } from "../identity";
import { fail, type Ctx, type Permission } from "../platform";

interface Assigned {
  parent_project_id: string | null;
  projects: { id: string }[];
  workspaces: { id: string }[];
}

// A set changes the inputs of every workspace it reaches, also where an
// override limits the caller. Rights on the owning project are not enough.
// Pass the assignments before and after a change to cover both.
export async function requireReach(c: Ctx, assignments: Assigned[], action: Permission) {
  // Only the organization owner manages the other sets.
  const owned = assignments.filter((s) => s.parent_project_id);
  const projects = owned.flatMap((s) => s.projects.map((p) => p.id));
  const workspaces = owned.flatMap((s) => s.workspaces.map((w) => w.id));
  if (!projects.length && !workspaces.length) return;
  const { results } = await c.var.db
    .prepare(`SELECT id FROM workspaces WHERE id IN (SELECT value FROM json_each(?))
      OR (NOT bootstrap AND project_id IN (SELECT value FROM json_each(?)))`)
    .bind(JSON.stringify(workspaces), JSON.stringify(projects))
    .all<{ id: string }>();
  const { workspacePermissions } = await visibility(c.env, c.var.principal);
  if (results.every(({ id }) => workspacePermissions.get(id)?.has(action))) return;
  c.set("requiredPermission", action);
  fail(403, "This variable set reaches a workspace where you lack the required permission");
}

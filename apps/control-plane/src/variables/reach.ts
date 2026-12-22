import { can, canEverywhere } from "../identity";
import { fail, type Ctx, type Permission } from "../platform";

export interface Assigned {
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
  const projects = new Set(owned.flatMap((s) => s.projects.map((p) => p.id)));
  const workspaces = new Set(owned.flatMap((s) => s.workspaces.map((w) => w.id)));
  if (!projects.size && !workspaces.size) return;
  if (await canEverywhere(c.env, c.var.principal, action, { projects, workspaces })) return;
  c.set("requiredPermission", action);
  fail(403, "This variable set reaches a workspace where you lack the required permission");
}

// Environment variables need the right to plan wherever they arrive. Bootstrap
// management writes variables for the owner but never starts runs.
export async function requirePlanReach(c: Ctx, assignments: Assigned[]) {
  if (await can(c.env, c.var.principal, "owner")) return;
  await requireReach(c, assignments, "plan");
}

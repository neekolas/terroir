export type Capability =
  | "read"
  | "runs:read"
  | "plan"
  | "queue"
  | "apply"
  | "state:read"
  | "state:write"
  | "lock"
  | "outputs"
  | "variables"
  | "variables:read"
  | "settings"
  | "admin"
  | "manage-access"
  | "create-workspaces"
  | "owner"
  | "tokens";
type Attributes = Record<string, unknown>;

export const admin: Capability[] = [
  "read",
  "runs:read",
  "plan",
  "queue",
  "apply",
  "state:read",
  "state:write",
  "lock",
  "outputs",
  "variables",
  "variables:read",
  "settings",
  "admin",
  "manage-access",
  "create-workspaces",
];

// CI uses a separate allowlist. In particular, queue cannot approve or create a speculative run.
export function ciPermissions(scope: string): Capability[] {
  const permitted: Capability[] = ["read", "runs:read"];
  if (scope === "plan" || scope === "apply") permitted.push("plan");
  if (scope === "queue" || scope === "apply") permitted.push("queue");
  if (scope === "apply") permitted.push("apply", "outputs");
  return permitted;
}

export function grantPermissions(grant: Attributes, projectOnly: boolean): Capability[] {
  const access = grant.access;
  if (access === "admin") return admin;
  const result: Capability[] = ["read"];
  if (projectOnly) {
    const rights = grant["project-access"] as Attributes | undefined;
    if (access === "maintain" || rights?.settings === "update" || rights?.settings === "delete")
      result.push("settings");
    if (
      access === "maintain" ||
      (grant["workspace-access"] as Attributes | undefined)?.create === true
    )
      result.push("create-workspaces");
    if (rights?.teams === "manage") result.push("manage-access");
    return result;
  }
  const custom = access === "custom";
  const w = (grant["workspace-access"] ?? grant) as Attributes;
  const write = access === "write" || access === "maintain";
  const runs = custom ? w.runs : write ? "apply" : access;
  const variables = custom ? w.variables : write ? "write" : "read";
  const state = custom ? w["state-versions"] : write ? "write" : "read";
  if (runs === "read" || runs === "plan" || runs === "apply") result.push("runs:read");
  if (runs === "plan" || runs === "apply") result.push("plan");
  if (runs === "apply") result.push("queue", "apply");
  if (variables === "read" || variables === "write") result.push("variables:read");
  if (variables === "write") result.push("variables");
  if (state === "read" || state === "write" || state === "read-outputs") result.push("outputs");
  if (state === "read" || state === "write") result.push("state:read");
  if (state === "write") result.push("state:write");
  if (write || w["workspace-locking"] === true || w.locking === true) result.push("lock");
  if (access === "maintain") result.push("settings");
  return result;
}

export interface Team {
  attributes: Attributes;
  projects: Map<string, Attributes>;
  workspaces: Map<string, Attributes>;
}
export function resolve(teams: Team[], workspace?: string, project?: string): Set<Capability> {
  const permitted = new Set<Capability>();
  function add(grant?: Attributes) {
    if (grant) for (const action of grantPermissions(grant, !workspace)) permitted.add(action);
  }
  for (const team of teams) {
    const flags = team.attributes["organization-access"] as Attributes | undefined;
    const scope = workspace ? "workspaces" : "projects";
    if (flags?.["manage-" + scope] === true) add({ access: "admin" });
    else if (flags?.["read-" + scope] === true) add({ access: "read" });
    const local = workspace ? team.workspaces.get(workspace) : undefined;
    if (project && local?.["override-project"] !== true) add(team.projects.get(project));
    add(local);
  }
  return permitted;
}

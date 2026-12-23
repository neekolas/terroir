export type Capability =
  | "read"
  | "runs:read"
  | "plans:read"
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
  | "read-access"
  | "delete-project"
  | "delete-workspace"
  | "move-workspaces"
  | "variable-sets:read"
  | "variable-sets:write"
  | "manage-access"
  | "manage-teams"
  | "audit:read"
  | "create-workspaces"
  | "owner"
  | "tokens";
type Attributes = Record<string, unknown>;

export const admin: Capability[] = [
  "read",
  "runs:read",
  "plans:read",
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
  "read-access",
  "delete-project",
  "delete-workspace",
  "move-workspaces",
  "variable-sets:read",
  "variable-sets:write",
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

// What a person can allow their own agents to do, from least to most.
export const agentLevels = ["none", "view", "start", "approve"] as const;
export type AgentLevel = (typeof agentLevels)[number];

// The most an agent can do at a level. It also never gets more than its person has.
// State, outputs and settings are missing on purpose.
export function agentPermissions(level: AgentLevel): Capability[] {
  const permitted: Capability[] = [];
  if (level === "none") return permitted;
  permitted.push("read", "runs:read", "plans:read", "variables:read");
  if (level !== "view") permitted.push("plan", "queue");
  if (level === "approve") permitted.push("apply");
  return permitted;
}
// The highest level that a person's own rights can fill in at least one workspace.
export function agentLimit(workspaces: Set<Capability>[]): AgentLevel {
  const some = (action: Capability) => workspaces.some((permitted) => permitted.has(action));
  if (some("apply")) return "approve";
  if (some("queue") || some("plan")) return "start";
  return some("read") ? "view" : "none";
}

// The provider reads granular permissions even for fixed presets. Use the same
// mapping on both the JSON:API representation and the authorization path.
export function workspacePreset(access: unknown) {
  const write = access === "write" || access === "maintain" || access === "admin";
  return {
    runs: write ? "apply" : access === "plan" ? "plan" : "read",
    variables: write ? "write" : "read",
    "state-versions": write ? "write" : "read",
    "sentinel-mocks": write ? "read" : "none",
    "workspace-locking": write,
    "run-tasks": access === "admin",
    "policy-overrides": false,
  };
}

export function grantPermissions(grant: Attributes, projectOnly: boolean): Capability[] {
  const access = grant.access;
  if (access === "admin") return admin;
  const result: Capability[] = ["read"];
  // Stock clients can still send workspace-access.move. A move changes who can
  // reach the workspace and which secrets it receives, so only admin allows it.
  const inherited = grant["workspace-access"] as Attributes | undefined;
  if (projectOnly) {
    const rights = grant["project-access"] as Attributes | undefined;
    if (access === "maintain" || rights?.settings === "update" || rights?.settings === "delete")
      result.push("settings");
    if (rights?.settings === "delete") result.push("delete-project");
    if (access === "maintain" || inherited?.create === true) result.push("create-workspaces");
    if (rights?.teams === "read" || rights?.teams === "manage") result.push("read-access");
    const sets = rights?.["variable-sets"];
    if (sets === "read" || sets === "write") result.push("variable-sets:read");
    if (sets === "write") result.push("variable-sets:write");
    if (rights?.teams === "manage") result.push("manage-access");
    return result;
  }
  if (inherited?.delete === true) result.push("delete-workspace");
  const w: Attributes = access === "custom" ? (inherited ?? grant) : workspacePreset(access);
  const { runs, variables, "state-versions": state } = w;
  if (runs === "read" || runs === "plan" || runs === "apply") result.push("runs:read");
  if (runs === "plan" || runs === "apply") result.push("plan");
  if (runs === "apply") result.push("queue", "apply");
  if (variables === "read" || variables === "write") result.push("variables:read");
  if (variables === "write") result.push("variables");
  if (state === "read" || state === "write" || state === "read-outputs") result.push("outputs");
  // A redacted plan shows what changes, never a value. People see it with the
  // state. It is separate so that an agent can have it without the state.
  if (state === "read" || state === "write") result.push("state:read", "plans:read");
  if (state === "write") result.push("state:write");
  if (w["workspace-locking"] === true || w.locking === true) result.push("lock");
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
  function add(grant?: Attributes, fromProject = false) {
    if (!grant) return;
    for (const action of grantPermissions(grant, !workspace)) {
      // Moving a workspace changes its inherited permissions. Only an admin
      // grant on the project, not on one workspace, can authorize it.
      if (action === "move-workspaces" && !fromProject) continue;
      permitted.add(action);
    }
  }
  for (const team of teams) {
    const flags = team.attributes["organization-access"] as Attributes | undefined;
    const scope = workspace ? "workspaces" : "projects";
    if (flags?.["manage-" + scope] === true) add({ access: "admin" });
    else if (flags?.["read-" + scope] === true) add({ access: "read" });
    const local = workspace ? team.workspaces.get(workspace) : undefined;
    if (project && local?.["override-project"] !== true) {
      add(team.projects.get(project), true);
      // Managing projects alone gives no rights on their workspaces. Only a
      // manager of both resources has admin on every project involved in a move.
      if (flags?.["manage-projects"] === true && flags["manage-workspaces"] === true)
        permitted.add("move-workspaces");
    }
    add(local);
  }
  return permitted;
}

import {
  admin,
  agentPermissions,
  ciPermissions,
  grantPermissions,
  resolve,
  type AgentLevel,
  type Team,
  type Capability,
} from "@terroir-infra/rbac";
import { fail, type Env, type Ctx, type Principal, type Row } from "../platform";
import { db, revalidate, userPrincipal, type User } from "./credentials";
import { activeUserQuery } from "./lifecycle";

interface Grants {
  principal: Principal;
  teams: Team[];
  projects: Set<string>;
  workspaces: Map<string, { id: string; project_id: string; bootstrap: number }>;
  shared: Set<string>;
  // Only for an agent: the rights of its person and the policy that narrows them.
  // `ended` gives no rights. These teams came from groups of a browser sign-in
  // that is over, and return with the next one.
  agent?: { person: Grants; rules: Rule[]; ended: Team[] };
}
type Rule = { target: string; project: string | null; level: AgentLevel };

function teamsOf(rows: Record<string, unknown>[]) {
  const teams = new Map<string, Team>();
  for (const row of rows) {
    const key = String(row.id);
    const team = teams.get(key) ?? {
      attributes: JSON.parse(String(row.attributes)),
      projects: new Map(),
      workspaces: new Map(),
    };
    if (row.workspace_id)
      team.workspaces.set(String(row.workspace_id), JSON.parse(String(row.grant_json)));
    if (row.project_id)
      team.projects.set(String(row.project_id), JSON.parse(String(row.grant_json)));
    teams.set(key, team);
  }
  return [...teams.values()];
}

async function load(
  env: Env,
  actor: Principal,
  workspaceId?: string,
  projectId?: string,
  all = false,
  continuing = false,
): Promise<Grants | null> {
  const principal = await revalidate(env, actor, continuing);
  if (!principal) return null;
  const agent = principal.kind === "agent";
  const session = db(env);
  const membership = session
    .prepare(`SELECT t.id,t.attributes,g.project_id,g.workspace_id,g.attributes AS grant_json
 FROM teams t LEFT JOIN team_grants g ON g.team_id=t.id
 WHERE t.id=? OR EXISTS (
  SELECT 1 FROM users u WHERE u.id=? AND u.disabled=0 AND (
   EXISTS (SELECT 1 FROM team_memberships m WHERE m.user_id=u.id AND m.team_id=t.id)
   OR (u.groups_expiry>unixepoch() AND EXISTS (
    SELECT 1 FROM json_each(u.groups_json) ug JOIN json_each(t.groups_json) tg ON tg.value=ug.value
   ))
  )
 )`)
    .bind(
      principal.kind === "team" ? principal.id : null,
      principal.kind === "user" || agent ? principal.id : null,
    );
  const projects = session
    .prepare("SELECT id FROM projects WHERE ? OR id=?")
    .bind(Number(all), projectId ?? null);
  const workspaces = session
    .prepare("SELECT id,project_id,bootstrap FROM workspaces WHERE ? OR id=?")
    .bind(Number(all), workspaceId ?? null);
  const shared = session
    .prepare(`SELECT w.id FROM workspaces w JOIN workspaces consumer ON consumer.id=?
 WHERE w.bootstrap=0 AND (w.global_remote_state=1 OR (w.project_remote_state=1 AND consumer.project_id=w.project_id)
 OR EXISTS (SELECT 1 FROM remote_state_consumers r WHERE r.producer_id=w.id AND r.consumer_id=consumer.id))`)
    .bind(principal.kind === "executor" ? principal.workspaceId! : null);
  const policy = [
    session.prepare(activeUserQuery).bind(principal.id),
    session
      .prepare(`SELECT coalesce(r.workspace_id,r.project_id) AS target,r.level,w.project_id AS project
 FROM agent_rules r LEFT JOIN workspaces w ON w.id=r.workspace_id WHERE r.user_id=?`)
      .bind(principal.id),
    session
      .prepare(`SELECT t.id,t.attributes,g.project_id,g.workspace_id,g.attributes AS grant_json
 FROM users u JOIN teams t LEFT JOIN team_grants g ON g.team_id=t.id
 WHERE u.id=? AND u.groups_expiry<=unixepoch() AND EXISTS (
  SELECT 1 FROM json_each(u.groups_json) ug JOIN json_each(t.groups_json) tg ON tg.value=ug.value
 )`)
      .bind(principal.id),
  ];
  const [grants, projectRows, workspaceRows, consumers, users, rules, ended] = await session.batch<
    Record<string, unknown>
  >([membership, projects, workspaces, shared, ...(agent ? policy : [])]);
  const ws = workspaceRows.results as { id: string; project_id: string; bootstrap: number }[];
  const loaded = {
    principal,
    teams: teamsOf(grants.results),
    projects: new Set(projectRows.results.map((r) => String(r.id))),
    workspaces: new Map(ws.map((w) => [w.id, w])),
    shared: new Set(consumers.results.map((r) => String(r.id))),
  };
  if (!agent) return loaded;
  const [user] = users.results as unknown as User[];
  if (!user) return null;
  // An agent holds no team of its own, so nothing can mistake it for its person.
  const person = { ...loaded, principal: userPrincipal(env, user) };
  return {
    ...loaded,
    teams: [],
    agent: { person, rules: rules.results as Rule[], ended: teamsOf(ended.results) },
  };
}

// What the person may do right now, cut down to what their policy allows.
function agentRights({ workspaces, agent }: Grants, workspaceId?: string, projectId?: string) {
  const { person, rules } = agent!;
  const held = effective(person, workspaceId, projectId);
  const level = (target?: string) => rules.find((r) => r.target === target)?.level;
  let allowed: Capability[] = ["read"];
  if (workspaceId) {
    const w = workspaces.get(workspaceId);
    if (!w || w.bootstrap) return new Set<Capability>();
    allowed = agentPermissions(level(w.id) ?? level(w.project_id) ?? "none");
  } else if (projectId) {
    // Only its name, if the policy covers the project or something in it.
    const named = rules.some(
      (r) => r.level !== "none" && (r.target === projectId || r.project === projectId),
    );
    if (!named) return new Set<Capability>();
  }
  return new Set(allowed.filter((action) => held.has(action)));
}

function effective(
  grants: Grants | null,
  workspaceId?: string,
  projectId?: string,
): Set<Capability> {
  if (!grants) return new Set();
  if (grants.agent) return agentRights(grants, workspaceId, projectId);
  const { principal: p, teams, workspaces, projects, shared } = grants;
  const w = workspaceId ? workspaces.get(workspaceId) : null;
  if (workspaceId && (!w || (projectId && projectId !== w.project_id))) return new Set();
  if (!workspaceId && projectId && !projects.has(projectId)) return new Set();
  const org = !workspaceId && !projectId;
  if (p.kind === "ci") {
    if (org) return new Set(["read"]);
    if (!workspaceId)
      return (p as Principal & { admission: { projectId: string } }).admission.projectId ===
        projectId
        ? new Set(["read"])
        : new Set();
    return p.workspaceId === workspaceId ? new Set(ciPermissions(p.scope!)) : new Set();
  }
  if (p.kind === "executor") {
    if (org) return new Set(["read"]);
    return workspaceId && shared.has(workspaceId) ? new Set(["outputs"]) : new Set();
  }
  if (p.kind === "management") {
    if (p.scope === "plan")
      return new Set(["read", "variables:read", "variable-sets:read", "settings"]);
    if (p.scope !== "apply") return new Set();
    const permitted = new Set<Capability>([
      "read",
      "variables:read",
      "variables",
      "owner",
      "settings",
      "read-access",
      "delete-project",
      "delete-workspace",
      "move-workspaces",
      "variable-sets:read",
      "variable-sets:write",
      "manage-access",
      "manage-teams",
      "admin",
      "create-workspaces",
    ]);
    if (p.manageTokens) permitted.add("tokens");
    return permitted;
  }
  if (p.kind === "boot") {
    const permitted = new Set<Capability>([...admin, "owner", "manage-teams"]);
    for (const action of ["apply", "queue", "plan"] as const) permitted.delete(action);
    return permitted;
  }
  if (p.kind === "user" && p.owner) {
    const permitted = new Set<Capability>([...admin, "owner", "manage-teams", "audit:read"]);
    if (!p.tokenId || p.scope === "tokens") permitted.add("tokens");
    return permitted;
  }
  if (w?.bootstrap) return new Set();
  if (p.kind === "organization" || (p.kind === "user" && p.orgRole === "admin")) {
    const permitted = new Set(admin);
    if (org) {
      permitted.add("manage-teams");
      if (p.kind === "user") permitted.add("audit:read");
    }
    return permitted;
  }
  if (org) return new Set(["read"]);
  return resolve(teams, workspaceId, w?.project_id ?? projectId);
}
export async function permissions(
  env: Env,
  p: Principal,
  workspaceId?: string,
  projectId?: string,
) {
  return effective(await load(env, p, workspaceId, projectId), workspaceId, projectId);
}
export async function visibility(env: Env, p: Principal, continuing = false) {
  const grants = await load(env, p, undefined, undefined, true, continuing);
  // What the actor may do in a workspace that is added to the project later.
  function permissionsWhenAdded(projectId: string) {
    grants?.workspaces.set("new:", { id: "new:", project_id: projectId, bootstrap: 0 });
    return effective(grants, "new:");
  }
  const workspaceIds = new Set<string>();
  const projectIds = new Set<string>();
  const projectPermissions = new Map<string, Set<Capability>>();
  const workspacePermissions = new Map<string, Set<Capability>>();
  const workspaceProjects = new Map<string, string>();
  if (grants) {
    for (const id of grants.projects) {
      const capabilities = effective(grants, undefined, id);
      if (!capabilities.has("read")) continue;
      projectIds.add(id);
      projectPermissions.set(id, capabilities);
    }
    for (const [id, workspace] of grants.workspaces) {
      const capabilities = effective(grants, id);
      if (!capabilities.has("read")) continue;
      workspaceIds.add(id);
      workspaceProjects.set(id, workspace.project_id);
      workspacePermissions.set(id, capabilities);
    }
  }
  // Where an agent would follow runs again after its person opens Terroir.
  const signInEnded = new Set<string>();
  if (grants?.agent?.ended.length) {
    const { person, ended } = grants.agent;
    const renewed = { ...person, teams: [...person.teams, ...ended] };
    const before = { ...grants, agent: { ...grants.agent, person: renewed } };
    for (const id of grants.workspaces.keys())
      if (!workspacePermissions.get(id)?.has("runs:read") && effective(before, id).has("runs:read"))
        signInEnded.add(id);
  }
  const managesAllWorkspaces =
    !!grants &&
    (effective(grants).has("admin") ||
      grants.teams.some(({ attributes }) => {
        const access = attributes["organization-access"] as Row | undefined;
        return access?.["manage-workspaces"] === true;
      }));
  return {
    live: !!grants,
    workspaceIds,
    projectIds,
    projectPermissions,
    workspacePermissions,
    workspaceProjects,
    permissionsWhenAdded,
    signInEnded,
    managesAllWorkspaces,
  };
}
export async function can(
  env: Env,
  p: Principal,
  action: Capability,
  workspaceId?: string,
  projectId?: string,
) {
  return (await permissions(env, p, workspaceId, projectId)).has(action);
}
// What keeps an agent from an action: the policy, which its person can change,
// or the rights of that person.
export async function agentObstacle(
  env: Env,
  agent: Principal,
  action: Capability,
  workspaceId: string,
) {
  const grants = await load(env, agent, workspaceId);
  if (effective(grants, workspaceId).has(action)) return null;
  const person = grants?.agent?.person ?? null;
  return effective(person, workspaceId).has(action) ? "policy" : "person";
}
// Whether the actor may do this in the given workspaces and in every workspace of
// the projects, including those created later. One snapshot covers everything,
// so a workspace that is deleted meanwhile cannot cause a refusal.
export async function canEverywhere(
  env: Env,
  p: Principal,
  action: Capability,
  { projects, workspaces }: { projects: Set<string>; workspaces: Set<string> },
) {
  const grants = await load(env, p, undefined, undefined, true);
  if (!grants) return false;
  const created = [...projects].map((project) => ({
    id: "new:" + project,
    project_id: project,
    bootstrap: 0,
  }));
  const reached = [...grants.workspaces.values()].filter(
    (w) => workspaces.has(w.id) || (!w.bootstrap && projects.has(w.project_id)),
  );
  for (const w of created) grants.workspaces.set(w.id, w);
  return [...reached, ...created].every((w) => effective(grants, w.id).has(action));
}
// Only for the durable admission persisted at enqueue. Never for an incoming HTTP request.
export async function canContinue(env: Env, p: Principal, action: Capability, workspaceId: string) {
  return effective(await load(env, p, workspaceId, undefined, false, true), workspaceId).has(
    action,
  );
}
// A project grant reaches the project, each ordinary workspace in it and every
// workspace added later. Compare what it adds in all three places, because an
// override can leave the caller with fewer rights on a single workspace.
export async function canGrantProject(
  env: Env,
  p: Principal,
  projectId: string,
  next: Row,
  previous: Row | null,
) {
  const grants = await load(env, p, undefined, undefined, true);
  if (!grants) return false;
  const held = effective(grants, undefined, projectId);
  // Bootstrap applies carry the owner's approval but not the run and state rights.
  if (held.has("owner")) return true;
  const covers = (permitted: Set<Capability>, projectOnly: boolean) => {
    const prior = new Set(previous ? grantPermissions(previous, projectOnly) : []);
    return grantPermissions(next, projectOnly).every((c) => prior.has(c) || permitted.has(c));
  };
  const added = { id: "ws-added-later", project_id: projectId, bootstrap: 0 };
  grants.workspaces.set(added.id, added);
  return (
    covers(held, true) &&
    [...grants.workspaces.values()]
      .filter((w) => w.project_id === projectId && !w.bootstrap)
      .every((w) => covers(effective(grants, w.id), false))
  );
}
export async function requirePermission(
  c: Ctx,
  action: Capability,
  workspaceId?: string,
  projectId?: string,
) {
  const permitted = await permissions(c.env, c.var.principal, workspaceId, projectId);
  if (permitted.has(action)) return;
  c.set("requiredPermission", action);
  if ((workspaceId || projectId) && !permitted.has("read")) fail(404, "Resource not found");
  fail(403, "Permission denied");
}

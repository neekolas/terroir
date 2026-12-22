import { dashboard, requireEditable } from "../ownership";
import { workspacePreset } from "@terroir-infra/rbac";
import { fail, id, json, type App, type Ctx, type Row } from "../platform";
import { canGrantProject, permissions, requirePermission } from "./authorization";
import { list, object, payload, string } from "./common";

type Target = "project" | "workspace";
type Grant = {
  id: string;
  attributes: string;
  team_id: string;
  project_id: string | null;
  workspace_id: string | null;
};
export function relationship(type: string, id: string) {
  return { data: { type, id } };
}
function related(data: Row, key: string) {
  return string(object(object(object(data.relationships)[key]).data).id);
}
function expanded(g: Grant, target: Target): Row {
  const grant = object(JSON.parse(g.attributes));
  if (target === "workspace" && grant.access !== "custom")
    return { ...grant, ...workspacePreset(grant.access) };
  return grant;
}
function resource(g: Grant, target: Target) {
  return {
    id: g.id,
    type: "team-" + target + "s",
    attributes: expanded(g, target),
    relationships: {
      team: relationship("teams", g.team_id),
      [target]: relationship(target + "s", g[(target + "_id") as "project_id" | "workspace_id"]!),
    },
  };
}
function choice(value: unknown, allowed: string[]) {
  if (typeof value !== "string" || !allowed.includes(value)) fail(422, "Invalid permission");
  return value;
}
function attributes(patch: Row, target: Target, current: Grant | null) {
  // hashicorp/tfe sends only changed fields, including an empty object for an
  // unchanged permission block. Preserve both nested siblings and explicit false.
  const previous = current ? expanded(current, target) : {};
  const input = { ...previous, ...patch };
  function block(name: string) {
    return {
      ...object(previous[name] ?? {}),
      ...(patch[name] === undefined ? {} : object(patch[name])),
    };
  }
  const access = choice(input.access, [
    "read",
    "write",
    "admin",
    "custom",
    target === "workspace" ? "plan" : "maintain",
  ]);
  if (access !== "custom") {
    // Check only fields supplied by the caller. The provider echoes empty
    // project blocks and treats the preset's computed permissions as read-only.
    const fields =
      target === "workspace"
        ? Object.keys(workspacePreset(access))
        : ["project-access", "workspace-access"];
    for (const field of fields) {
      if (!Object.hasOwn(patch, field)) continue;
      if (target === "project" && !Object.keys(object(patch[field])).length) continue;
      const label = field[0].toUpperCase() + field.slice(1).replaceAll("-", " ");
      fail(
        422,
        `${label} is read-only when access level is '${access}'; use the 'custom' access level to set this attribute.`,
        "invalid attribute",
      );
    }
    return {
      access,
      ...(target === "workspace" ? { "override-project": input["override-project"] === true } : {}),
    };
  }
  const rights = target === "project" ? block("workspace-access") : input;
  const runs = choice(rights.runs ?? "read", ["read", "plan", "apply"]);
  const state = choice(rights["state-versions"] ?? "none", [
    "none",
    "read-outputs",
    "read",
    "write",
  ]);
  const variables = choice(rights.variables ?? "none", ["none", "read", "write"]);
  const fields = {
    runs,
    "state-versions": state,
    variables,
    "sentinel-mocks": choice(rights["sentinel-mocks"] ?? "none", ["none", "read"]),
    "run-tasks": rights["run-tasks"] === true,
    "policy-overrides": rights["policy-overrides"] === true,
  };
  if (target === "workspace")
    return {
      access,
      ...fields,
      "workspace-locking": rights["workspace-locking"] === true,
      "override-project": rights["override-project"] === true,
    };
  const project = block("project-access");
  return {
    access,
    "workspace-access": {
      ...fields,
      create: rights.create === true,
      locking: rights.locking === true,
      move: rights.move === true,
      delete: rights.delete === true,
    },
    "project-access": {
      settings: choice(project.settings ?? "read", ["read", "update", "delete"]),
      teams: choice(project.teams ?? "none", ["none", "read", "manage"]),
      "variable-sets": choice(project["variable-sets"] ?? "none", ["none", "read", "write"]),
    },
  };
}
async function handle(c: Ctx, target: Target) {
  const column = target === "project" ? "project_id" : "workspace_id";
  const method = c.req.method;
  const data = method === "PATCH" || method === "POST" ? object((await payload(c)).data) : {};
  const grantId = c.req.param("grant");
  const session = c.var.db;
  const current = grantId
    ? await session
        .prepare("SELECT * FROM team_grants WHERE id=? AND " + column + " IS NOT NULL")
        .bind(grantId)
        .first<Grant>()
    : null;
  if (grantId && !current) fail(404, "Grant not found");
  const destination =
    current?.[column] ??
    (method === "GET" ? string(c.req.query("filter[" + target + "][id]")) : related(data, target));
  if (!(method === "GET" && c.var.principal.kind === "management")) {
    await requirePermission(
      c,
      method === "GET" ? "read-access" : "manage-access",
      target === "workspace" ? destination : undefined,
      target === "project" ? destination : undefined,
    );
  }
  if (method === "GET") {
    if (current) return json(resource(current, target));
    const rows = await session
      .prepare("SELECT * FROM team_grants WHERE " + column + "=? ORDER BY id")
      .bind(destination)
      .all<Grant>();
    return list(
      c,
      rows.results.map((g) => resource(g, target)),
    );
  }
  if (current) requireEditable(c, JSON.parse(current.attributes)["iac-managed"]);
  if (method === "DELETE") {
    if (
      !(await session
        .prepare("DELETE FROM team_grants WHERE id=? AND attributes=? RETURNING id")
        .bind(current!.id, current!.attributes)
        .first())
    )
      fail(409, "Grant changed. Reload and try again.");
    return c.body(null, 204);
  }
  const teamId = current?.team_id ?? related(data, "team");
  const props = attributes(object(data.attributes), target, current);
  // Only a workspace admin can manage grants on a single workspace, and an admin
  // already holds every right such a grant can give. Project grants can be
  // managed with less, so they must not exceed the caller's own rights.
  if (
    target === "project" &&
    !(await canGrantProject(
      c.env,
      c.var.principal,
      destination,
      props,
      current && object(JSON.parse(current.attributes)),
    ))
  )
    fail(
      403,
      "This grant includes permissions that you do not have on the project or on one of its workspaces.",
    );
  // An override takes the team's project rights away on this workspace. Without
  // this check a workspace admin could shut out the admins of the project.
  if (target === "workspace" && "override-project" in props && props["override-project"]) {
    const project = await session
      .prepare("SELECT project_id FROM workspaces WHERE id=?")
      .bind(destination)
      .first<string>("project_id");
    const allowed = await permissions(c.env, c.var.principal, undefined, project ?? undefined);
    if (!project || !allowed.has("manage-access")) {
      c.set("requiredPermission", "manage-access");
      fail(403, "Overriding project permissions requires team access management on the project.");
    }
  }
  const serialized = JSON.stringify({ ...props, "iac-managed": !dashboard(c) });
  const statement = current
    ? session
        .prepare("UPDATE team_grants SET attributes=? WHERE id=? AND attributes=? RETURNING *")
        .bind(serialized, current.id, current.attributes)
    : session
        .prepare(
          "INSERT INTO team_grants(id,team_id," +
            column +
            ",attributes) VALUES(?,?,?,?) RETURNING *",
        )
        .bind(id(target === "project" ? "tprj" : "tws"), teamId, destination, serialized);
  let result;
  try {
    result = await statement.first<Grant>();
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed"))
      fail(422, "Team has already been assigned to this " + target);
    if (String(error).includes("FOREIGN KEY constraint failed"))
      fail(422, "Unknown team or target");
    throw error;
  }
  if (!result) fail(409, "Grant changed. Reload and try again.");
  return json(resource(result, target), current ? 200 : 201);
}
export function registerGrants(app: App) {
  for (const target of ["project", "workspace"] as const) {
    const path = "/api/v2/team-" + target + "s";
    app.on(["GET", "POST"], path, (c) => handle(c, target));
    app.on(["GET", "PATCH", "DELETE"], path + "/:grant", (c) => handle(c, target));
  }
}

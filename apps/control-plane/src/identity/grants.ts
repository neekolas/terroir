import { fail, id, json, type App, type Ctx, type Row } from "../platform";
import { requirePermission } from "./authorization";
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
function resource(g: Grant, target: Target) {
  return {
    id: g.id,
    type: "team-" + target + "s",
    attributes: JSON.parse(g.attributes),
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
function attributes(input: Row, target: Target) {
  const access = choice(input.access, [
    "read",
    "write",
    "admin",
    "custom",
    target === "workspace" ? "plan" : "maintain",
  ]);
  if (access !== "custom")
    return {
      access,
      ...(target === "workspace" ? { "override-project": input["override-project"] === true } : {}),
    };
  const rights = target === "project" ? object(input["workspace-access"]) : input;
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
    "sentinel-mocks": rights["sentinel-mocks"] ?? "none",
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
  const project = object(input["project-access"]);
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
      "variable-sets": project["variable-sets"] ?? "none",
    },
  };
}
async function handle(c: Ctx, target: Target) {
  const column = target === "project" ? "project_id" : "workspace_id";
  const grantId = c.req.param("grant");
  const session = c.var.db;
  const current = grantId
    ? await session
        .prepare("SELECT * FROM team_grants WHERE id=? AND " + column + " IS NOT NULL")
        .bind(grantId)
        .first<Grant>()
    : null;
  if (grantId && !current) fail(404, "Grant not found");
  const method = c.req.method;
  const data = method === "PATCH" || method === "POST" ? object((await payload(c)).data) : {};
  const destination =
    current?.[column] ??
    (method === "GET" ? string(c.req.query("filter[" + target + "][id]")) : related(data, target));
  if (!(method === "GET" && c.var.principal.kind === "management")) {
    await requirePermission(
      c,
      "manage-access",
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
  if (method === "DELETE") {
    await session.prepare("DELETE FROM team_grants WHERE id=?").bind(current!.id).run();
    return c.body(null, 204);
  }
  const teamId = current?.team_id ?? related(data, "team");
  const props = attributes(
    { ...(current && JSON.parse(current.attributes)), ...object(data.attributes) },
    target,
  );
  const serialized = JSON.stringify(props);
  const statement = current
    ? session
        .prepare("UPDATE team_grants SET attributes=? WHERE id=? RETURNING *")
        .bind(serialized, current.id)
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
    if (String(error).includes("constraint failed")) fail(422, "Unknown team or duplicate grant");
    throw error;
  }
  if (!result) fail(404, "Grant not found");
  return json(resource(result, target), current ? 200 : 201);
}
export function registerGrants(app: App) {
  for (const target of ["project", "workspace"] as const) {
    const path = "/api/v2/team-" + target + "s";
    app.on(["GET", "POST"], path, (c) => handle(c, target));
    app.on(["GET", "PATCH", "DELETE"], path + "/:grant", (c) => handle(c, target));
  }
}

import { audit } from "./events";
import { requirePermission } from "./identity";
import { fail, json, type App, type Ctx } from "./platform";
import { Records } from "./records";
import { page, resource } from "./variables/json";
import { effectiveVariables } from "./variables/resolve";
import { attach, deleteSet, getSet, listSets, readSet, writeSet } from "./variables/sets";
import {
  changeVariable,
  readVariables,
  variableResource,
  type StoredVariable,
} from "./variables/values";

export { resolveVariables, variableRevision } from "./variables/resolve";
export { workspaceVariableRefs, type ResolvedVariable } from "./variables/values";

export class VariableSetDO extends Records {
  async variableRefs() {
    const { value } = await this.readRecord<StoredVariable[]>("variables");
    return (value ?? []).map(({ id }) => ({ type: "vars", id }));
  }

  async retire() {
    // Leave a tombstone. Even a writer racing the directory deletion
    // cannot recreate the old set's values on a failed CAS retry.
    for (;;) {
      const { version } = await this.readRecord("variables");
      if (await this.compareAndSet("variables", version, null)) return;
    }
  }
}

async function parent(c: Ctx, write: boolean) {
  const setId = c.req.param("setId");
  if (setId) return (await getSet(c, setId, write)).id;
  const wsId = c.req.param("workspaceId")!;
  await requirePermission(c, write ? "variables" : "variables:read", wsId);
  if (
    !(await c.var.db
      .prepare("SELECT 1 FROM workspaces WHERE id=? AND delete_token IS NULL")
      .bind(wsId)
      .first())
  )
    fail(404, "Workspace not found");
  return wsId;
}

async function read(c: Ctx) {
  const scope = await parent(c, false);
  const { variables } = await readVariables(c.env, scope);
  const variableId = c.req.param("variableId");
  await audit(c.env, c.var.principal, "var.read", scope);
  if (variableId) {
    const v = variables.find((v) => v.id === variableId) ?? fail(404, "Variable not found");
    return json(variableResource(scope, v));
  }
  const { items, meta } = page(c, variables);
  return json(
    items.map((v) => variableResource(scope, v)),
    200,
    { meta },
  );
}

async function effective(c: Ctx) {
  const ws = await parent(c, false);
  const { variables, projectId } = await effectiveVariables(c.env, ws);
  const { items, meta } = page(c, variables);
  await audit(c.env, c.var.principal, "var.read", ws);
  await requirePermission(c, "variables:read", ws, projectId);
  return json(
    items.map(({ source, variable }) =>
      variableResource(source.id, variable, {
        source: source.scope,
        "source-id": source.id,
        "source-name": source.name,
        priority: Boolean(source.priority),
      }),
    ),
    200,
    { meta },
  );
}

async function write(c: Ctx) {
  const scope = await parent(c, true);
  const variableId = c.req.param("variableId");
  const attrs =
    c.req.method === "DELETE" ? null : (await resource(c, "vars", variableId)).attributes;
  const result = await changeVariable(c.env, scope, variableId, attrs);
  return result ? json(variableResource(scope, result), variableId ? 200 : 201) : c.body(null, 204);
}

export function registerVariables(app: App): void {
  const workspace = "/api/v2/workspaces/:workspaceId";
  const org = "/api/v2/organizations/:org/varsets";
  const set = "/api/v2/varsets/:setId";
  for (const collection of [workspace + "/vars", set + "/relationships/vars"]) {
    app.get(collection, read);
    app.post(collection, write);
    app.get(collection + "/:variableId", read);
    app.patch(collection + "/:variableId", write);
    app.delete(collection + "/:variableId", write);
  }
  app.get(workspace + "/all-vars", effective);
  app.get(workspace + "/varsets", listSets);
  app.get("/api/v2/projects/:projectId/varsets", listSets);
  app.get(org, listSets);
  app.post(org, writeSet);
  app.get(set, readSet);
  app.patch(set, writeSet);
  app.delete(set, deleteSet);
  for (const type of ["workspaces", "projects"] as const) {
    app.on(["POST", "DELETE"], set + "/relationships/" + type, (c) => attach(c, type));
  }
}

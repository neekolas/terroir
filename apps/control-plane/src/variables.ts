import { sha256Hex } from "@terroir-infra/crypto";
import { audit } from "./events";
import { can, requirePermission } from "./identity";
import { fail, json, type App, type Ctx } from "./platform";
import { Records } from "./records";
import { page, resource } from "./variables/json";
import { requirePlanReach, requireReach } from "./variables/reach";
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
  variableRefs() {
    const { value } = this.readRecord<StoredVariable[]>("variables");
    return (value ?? []).map(({ id }) => ({ type: "vars", id }));
  }

  retire() {
    // Leave a tombstone. Even a writer racing the directory deletion
    // cannot recreate the old set's values on a failed CAS retry.
    const { version } = this.readRecord("variables");
    this.compareAndSet("variables", version, null);
  }
}

async function parent(c: Ctx, write: boolean) {
  const setId = c.req.param("setId");
  if (setId) {
    const set = await getSet(c, setId, write);
    if (write) await requireReach(c, [set], "variables");
    return set.id;
  }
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

// The console polls two lists per workspace. Recheck access on every poll,
// but only send and audit data when the authorized page actually changes.
async function variablePage(
  c: Ctx,
  scope: string,
  rows: ReturnType<typeof variableResource>[],
  meta: object,
) {
  // Agents see which variables exist, never a value, sensitive or not.
  if (c.var.principal.kind === "agent") for (const row of rows) row.attributes.value = null;
  const browser = new URL(c.req.url).pathname.startsWith("/api/internal/");
  const tag = browser
    ? '"' +
      sha256Hex(new TextEncoder().encode(JSON.stringify([c.var.principal.id, scope, rows, meta]))) +
      '"'
    : undefined;
  if (tag && c.req.header("If-None-Match") === tag)
    return new Response(null, { status: 304, headers: { ETag: tag } });
  await audit(c.env, c.var.principal, "var.read", scope);
  const response = json(rows, 200, { meta });
  if (tag) response.headers.set("ETag", tag);
  return response;
}

async function read(c: Ctx) {
  const scope = await parent(c, false);
  const { variables } = await readVariables(c.env, scope);
  const variableId = c.req.param("variableId");
  if (variableId) {
    await audit(c.env, c.var.principal, "var.read", scope);
    const v = variables.find((v) => v.id === variableId) ?? fail(404, "Variable not found");
    return json(variableResource(scope, v));
  }
  const { items, meta } = page(c, variables);
  return variablePage(
    c,
    scope,
    items.map((v) => variableResource(scope, v)),
    meta,
  );
}

async function effective(c: Ctx) {
  const ws = await parent(c, false);
  const { variables, projectId } = await effectiveVariables(c.env, ws);
  const { items, meta } = page(c, variables);
  const response = await variablePage(
    c,
    ws,
    items.map(({ source, variable }) =>
      variableResource(source.id, variable, {
        source: source.scope,
        "source-id": source.id,
        "source-name": source.name,
        priority: Boolean(source.priority),
      }),
    ),
    meta,
  );
  await requirePermission(c, "variables:read", ws, projectId);
  return response;
}

// An environment variable configures Terraform and its providers themselves,
// down to the servers they talk to and the programs they start. Changing one
// takes the right to run code in the workspace.
async function authorizeEnvironment(c: Ctx, scope: string) {
  const setId = c.req.param("setId");
  if (setId) return requirePlanReach(c, [await getSet(c, setId, true)]);
  // Bootstrap management writes variables but never starts runs.
  if (await can(c.env, c.var.principal, "owner", scope)) return;
  await requirePermission(c, "plan", scope);
}

async function write(c: Ctx) {
  const scope = await parent(c, true);
  const variableId = c.req.param("variableId");
  const attrs =
    c.req.method === "DELETE" ? null : (await resource(c, "vars", variableId)).attributes;
  const result = await changeVariable(c, scope, variableId, attrs, () =>
    authorizeEnvironment(c, scope),
  );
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

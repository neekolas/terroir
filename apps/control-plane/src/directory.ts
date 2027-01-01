import { terraformReleases } from "@terroir-infra/domain";
import { dashboard, requireEditable } from "./ownership";
import { permissions, requirePermission, visibility } from "./identity";
import { fail, id, json, type App, type Ctx, type Row } from "./platform";
import { Records } from "./records";
import {
  bootstrapName,
  data,
  defaultProject,
  document,
  legacyTag,
  mergeTags,
  mode,
  name,
  parseTags,
  projectId,
  resourceId,
  resources,
  settings,
  workspaceSettings,
  type Settings,
  type WorkspaceSettings,
} from "./directory/input";
import { allowedProjects, listing, pageOf } from "./directory/list";
import { bindings, flatTag, organization, present } from "./directory/resources";
import { cancelPending, requireNoApply } from "./directory/moves";
import {
  deleteWorkspace,
  entry,
  info,
  move,
  save,
  write,
  type Entry,
  type Table,
} from "./directory/store";

export { workspaceResource } from "./directory/resources";
export { getWorkspace, type WorkspaceInfo } from "./directory/store";

// The inherited records API publishes the committed settings revision.
// Project membership is the directory FK, so moves never need two writes.
export class ProjectDO extends Records {}

const org = "/api/v2/organizations/:org";
const projects = "/api/v2/projects/:id";
const workspaces = "/api/v2/workspaces/:id";

function checkOrg(c: Ctx) {
  if (c.req.param("org") !== c.env.ORG_NAME) fail(404, "Organization not found.");
}

// The browser freezes its dialog on open. A subsequent GET or socket
// invalidation must not authorize overwriting a different revision. Stock
// Terraform clients continue to use their declarative request shape.
async function reviewed(c: Ctx, row: Entry, attributes?: Row) {
  requireEditable(c, JSON.parse(row.settings).managed);
  if (!dashboard(c)) return;
  const input =
    attributes ??
    (c.req.raw.body
      ? await c.req.json<Row>().catch(() => fail(400, "Expected a JSON document."))
      : undefined);
  if (input?.revision !== row.revision)
    fail(409, "Settings changed. Reopen the dialog and review the current values.");
  return input;
}

async function list(c: Ctx, table: Table, producer?: string) {
  if (!producer) checkOrg(c);
  const { rows, meta, visible } = await listing(c, table, producer);
  return present(c, rows, 200, meta, visible);
}

function registerOrg(app: App) {
  app.get("/api/v2/organizations", async (c) => {
    const item = await organization(c);
    const query = c.req.query("q")?.toLowerCase();
    const match =
      !query ||
      [c.env.ORG_NAME, c.env.OWNER_EMAIL].some((value) => value.toLowerCase().includes(query));
    return pageOf(c, match ? [item] : []);
  });
  app.get(org, async (c) => {
    checkOrg(c);
    return json(await organization(c));
  });
  app.patch(org, async (c) => {
    checkOrg(c);
    await requirePermission(c, "admin");
    const { attrs } = await document(c, "organizations", c.env.ORG_NAME);
    if (Object.keys(attrs).some((k) => k !== "default-execution-mode"))
      fail(422, "Only the default execution mode can be changed.");
    if ("default-execution-mode" in attrs) {
      requireEditable(
        c,
        await c.var.db.prepare("SELECT managed FROM organization_settings").first("managed"),
      );
      await write(
        c.var.db
          .prepare(
            "UPDATE organization_settings SET execution_mode=?,managed=?2 WHERE managed=0 OR ?2=1",
          )
          .bind(mode(attrs["default-execution-mode"]), Number(!dashboard(c))),
      );
    }
    return json(await organization(c));
  });
  app.post("/api/v2/organizations", () =>
    fail(403, "This installation supports one organization."),
  );
  app.delete(org, () => fail(403, "The organization cannot be deleted."));
  app.get(org + "/entitlement-set", async (c) => {
    checkOrg(c);
    await requirePermission(c, "read");
    return json({
      type: "entitlement-sets",
      id: c.env.ORG_NAME,
      attributes: {
        operations: true,
        "state-storage": true,
        teams: true,
        "audit-logging": true,
        sso: true,
        assessments: true,
        "private-module-registry": false,
        sentinel: false,
        "run-tasks": false,
        agents: false,
        "vcs-integrations": false,
        "cost-estimation": false,
      },
    });
  });
  app.get("/api/v2/admin/terraform-versions", async (c) => {
    await requirePermission(c, "read");
    return pageOf(
      c,
      terraformReleases.map(({ version }) => ({
        type: "terraform-versions",
        id: "tf-" + version,
        attributes: { version, enabled: true, official: true, deprecated: false, beta: false },
      })),
    );
  });
  app.get(org + "/tags", async (c) => {
    checkOrg(c);
    const visible = await visibility(c.env, c.var.principal);
    const tags = await c.var.db
      .prepare(`SELECT DISTINCT tag.value->>'key' AS key FROM workspaces w,json_each(w.settings,'$.tags') tag
      WHERE (w.id,w.project_id) IN (SELECT key,value FROM json_each(?))
        AND tag.value->>'value'='' AND instr(lower(tag.value->>'key'),lower(?))>0 ORDER BY key`)
      .bind(JSON.stringify(allowedProjects(visible)), c.req.query("q") ?? "")
      .all<{ key: string }>();
    return pageOf(
      c,
      tags.results.map((t) => flatTag({ ...t, value: "" })),
    );
  });
}

function registerProjects(app: App) {
  app.get(org + "/projects", (c) => list(c, "projects"));
  app.post(org + "/projects", async (c) => {
    checkOrg(c);
    await requirePermission(c, "admin");
    const { attrs, rels } = await document(c, "projects");
    if (c.env.TERROIR_INSTALL_ID && name(attrs.name, true).toLowerCase() === bootstrapName)
      fail(403, "The installer creates the bootstrap project.");
    return present(
      c,
      await save(c, id("prj"), name(attrs.name, true), settings(c, attrs, rels)),
      201,
    );
  });
  app.get(projects, async (c) => present(c, await entry(c, "projects")));
  app.patch(projects, async (c) => {
    const row = await entry(c, "projects");
    await requirePermission(c, "settings", undefined, row.id);
    if (c.env.TERROIR_INSTALL_ID && row.name === bootstrapName)
      fail(403, "The bootstrap project is reserved.");
    const { attrs, rels } = await document(c, "projects", row.id);
    await reviewed(c, row, attrs);
    const updated = settings(c, attrs, rels, JSON.parse(row.settings));
    return present(
      c,
      await save(
        c,
        row.id,
        name(attrs.name === undefined ? row.name : attrs.name, true),
        updated,
        row,
      ),
    );
  });
  app.delete(projects, async (c) => {
    const row = await entry(c, "projects");
    await requirePermission(c, "delete-project", undefined, row.id);
    await reviewed(c, row);
    if (row.id === defaultProject) fail(422, "Cannot delete the default project.");
    await write(
      c.var.db.prepare("DELETE FROM projects WHERE id=? AND revision=?").bind(row.id, row.revision),
    );
    return c.body(null, 204);
  });
  app.post(projects + "/relationships/workspaces", async (c) => {
    const dest = await entry(c, "projects");
    await requirePermission(c, "move-workspaces", undefined, dest.id);
    const items = resources(await data(c), "workspaces");
    if (!items.length || items.length > 100) fail(422, "Choose 1–100 workspaces.");
    const revisions = new Map<string, number>();
    const moving: string[] = [];
    for (const item of items) {
      const row = await entry(c, "workspaces", resourceId(item.id));
      await requirePermission(c, "move-workspaces", row.id, row.project_id);
      if (row.name === bootstrapName) fail(403, "The bootstrap workspace cannot be moved.");
      requireEditable(c, JSON.parse(row.settings).managed);
      revisions.set(row.id, row.revision);
      if (row.project_id !== dest.id) moving.push(row.id);
    }
    await requireNoApply(c.env, moving);
    let moved: string[] = [];
    try {
      await move(c, revisions, dest.id);
      moved = moving;
    } finally {
      // Include workspaces that an earlier attempt with a lost reply moved.
      await cancelPending(c.env, [...revisions.keys()], c.var.principal, moved);
    }
    return c.body(null, 204);
  });
}

async function workspaceByPath(c: Ctx) {
  const key = c.req.param("name");
  return entry(c, "workspaces", key ?? c.req.param("id"), key !== undefined);
}

async function updateWorkspace(c: Ctx) {
  const row = await workspaceByPath(c);
  const allowed = await permissions(c.env, c.var.principal, row.id, row.project_id);
  if (!allowed.has("read")) fail(404, "Workspace not found.");
  const { attrs, rels } = await document(c, "workspaces", row.id);
  const snapshot = await reviewed(c, row, attrs);
  const target = projectId(rels, row.project_id);
  const moving = target !== row.project_id;
  const moveOnly =
    moving && Object.keys(attrs).length === (snapshot ? 1 : 0) && Object.keys(rels).length === 1;
  if (!moveOnly && !allowed.has("settings")) fail(403, "Permission denied.");
  const next = name(attrs.name === undefined ? row.name : attrs.name);
  const bootstrap = row.name === bootstrapName;
  if (bootstrap && !allowed.has("owner")) fail(403, "Permission denied.");
  if (bootstrap && c.env.TERROIR_INSTALL_ID)
    fail(403, "The installer manages bootstrap workspace settings.");
  if ((next === bootstrapName) !== bootstrap || (bootstrap && target !== row.project_id))
    fail(403, "The bootstrap workspace name and project are fixed.");
  if (moving) {
    if (!allowed.has("move-workspaces")) fail(403, "Permission denied.");
    await requirePermission(c, "move-workspaces", undefined, target);
  }
  const previous: WorkspaceSettings = JSON.parse(row.settings);
  const updated = moveOnly ? previous : workspaceSettings(c, attrs, rels, bootstrap, previous);
  if (
    !allowed.has("admin") &&
    (updated.globalRemoteState !== previous.globalRemoteState ||
      updated.projectRemoteState !== previous.projectRemoteState)
  )
    fail(403, "Permission denied.");
  if (!moving) return present(c, await save(c, row.id, next, updated, row, target));
  await requireNoApply(c.env, [row.id]);
  let moved: string[] = [];
  try {
    const saved = await save(c, row.id, next, updated, row, target);
    moved = [row.id];
    return await present(c, saved);
  } finally {
    await cancelPending(c.env, [row.id], c.var.principal, moved);
  }
}

async function remove(c: Ctx, safe: boolean) {
  const row = await workspaceByPath(c);
  await requirePermission(c, "delete-workspace", row.id, row.project_id);
  await reviewed(c, row);
  await deleteWorkspace(c, row, safe);
  return c.body(null, 204);
}

function registerWorkspaces(app: App) {
  app.get(org + "/workspaces", (c) => list(c, "workspaces"));
  app.post(org + "/workspaces", async (c) => {
    checkOrg(c);
    const { attrs, rels } = await document(c, "workspaces");
    const project = projectId(rels);
    const wsName = name(attrs.name);
    const bootstrap = wsName === bootstrapName;
    if (bootstrap && c.env.TERROIR_INSTALL_ID)
      fail(403, "The installer creates the bootstrap workspace.");
    await requirePermission(c, "create-workspaces", undefined, project);
    if (bootstrap) await requirePermission(c, "owner");
    const s = workspaceSettings(c, attrs, rels, bootstrap);
    if (s.globalRemoteState || s.projectRemoteState)
      await requirePermission(c, "admin", undefined, project);
    return present(c, await save(c, id("ws"), wsName, s, undefined, project), 201);
  });
  for (const path of [workspaces, org + "/workspaces/:name"]) {
    app.get(path, async (c) => present(c, await workspaceByPath(c)));
    app.patch(path, updateWorkspace);
    app.post(path + "/actions/safe-delete", (c) => remove(c, true));
    app.delete(path, (c) => remove(c, false));
  }
}

async function updateTags(c: Ctx, row: Entry, flat: boolean) {
  const ws = row.project_id !== undefined;
  if (ws) await requirePermission(c, "settings", row.id, row.project_id);
  else await requirePermission(c, "settings", undefined, row.id);
  if (row.name === bootstrapName && c.env.TERROIR_INSTALL_ID)
    fail(403, "The installer manages bootstrap settings.");
  if (row.name === bootstrapName && ws) await requirePermission(c, "owner");
  const s: Settings = JSON.parse(row.settings);
  requireEditable(c, s.managed);
  const changes = parseTags(await data(c), flat, s.tags);
  s.tags = mergeTags(s.tags, flat ? changes.filter(legacyTag) : changes, c.req.method === "DELETE");
  const updated = await save(c, row.id, row.name, s, row, row.project_id);
  return flat ? c.body(null, 204) : json(bindings(updated, false));
}

function registerTags(app: App) {
  for (const table of ["workspaces", "projects"] as const) {
    const path = table === "workspaces" ? workspaces : projects;
    for (const type of ["tag-bindings", "effective-tag-bindings"]) {
      app.get(path + "/" + type, async (c) => {
        const row = await entry(c, table);
        if (table === "workspaces") await requirePermission(c, "read", row.id);
        else await requirePermission(c, "read", undefined, row.id);
        return json(bindings(row, type === "effective-tag-bindings"));
      });
    }
    app.patch(path + "/tag-bindings", async (c) => updateTags(c, await entry(c, table), false));
  }
  const tags = workspaces + "/relationships/tags";
  app.get(tags, async (c) => {
    const row = await entry(c, "workspaces");
    await requirePermission(c, "read", row.id);
    const q = c.req.query("name") ?? "";
    return pageOf(
      c,
      info(row)
        .tags.filter((t) => legacyTag(t) && t.key.includes(q))
        .map(flatTag),
    );
  });
  app.on(["POST", "DELETE"], tags, async (c) => updateTags(c, await entry(c, "workspaces"), true));
}

function registerConsumers(app: App) {
  const consumers = workspaces + "/relationships/remote-state-consumers";
  app.get(consumers, async (c) => {
    const row = await entry(c, "workspaces");
    await requirePermission(c, "read", row.id);
    return list(c, "workspaces", row.id);
  });
  app.on(["POST", "PATCH", "DELETE"], consumers, async (c) => {
    const row = await entry(c, "workspaces");
    await requirePermission(c, "admin", row.id);
    const s = info(row);
    if (s.bootstrap || s.globalRemoteState || s.projectRemoteState)
      fail(422, "Explicit output grants are unavailable for this workspace or sharing mode.");
    const snapshot = await reviewed(c, row);
    const ids = resources(snapshot ? snapshot.data : await data(c), "workspaces").map((item) =>
      resourceId(item.id),
    );
    const db = c.var.db;
    const { workspaceIds, managesAllWorkspaces } = await visibility(c.env, c.var.principal);
    // The stock replace route requires organization-wide workspace management.
    // The browser instead supplies the reviewed revision and complete prior set.
    if (c.req.method === "PATCH" && !snapshot && !managesAllWorkspaces)
      fail(404, "Workspace not found.");
    const unknown = ids.filter((id) => !workspaceIds.has(id));
    if (ids.includes(row.id)) fail(422, "Invalid consumer workspace.");
    if (unknown.length) {
      // Terraform can delete a consumer before removing its grant. The FK
      // already removed it. A live workspace still has to be readable.
      if (
        c.req.method !== "DELETE" ||
        (await db
          .prepare("SELECT 1 FROM workspaces WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1")
          .bind(JSON.stringify(unknown))
          .first())
      )
        fail(422, "Invalid consumer workspace.");
    }
    const unique = new Set(ids);
    const requested = JSON.stringify([...unique]);
    const grants = await db
      .prepare("SELECT consumer_id FROM remote_state_consumers WHERE producer_id=?")
      .bind(row.id)
      .all<{ consumer_id: string }>();
    const current = new Set(grants.results.map((grant) => grant.consumer_id));
    // The list and workspace can refresh independently. Replacing only the
    // visible subset would silently revoke grants the editor never saw.
    if (
      c.req.method === "PATCH" &&
      grants.results.some(({ consumer_id }) => !workspaceIds.has(consumer_id))
    ) {
      if (!snapshot) fail(404, "Workspace not found.");
      fail(409, "An administrator who can see all consumers must replace this list.");
    }
    if (snapshot && c.req.method === "PATCH") {
      const prior = snapshot.previous;
      const seen = new Set(Array.isArray(prior) ? prior : []);
      if (
        !Array.isArray(prior) ||
        seen.size !== current.size ||
        grants.results.some(({ consumer_id }) => !seen.has(consumer_id))
      )
        fail(409, "The list changed. Review all consumers before replacing it.");
    }
    // Replaying an idempotent grant must not disable a queued automatic apply.
    const unchanged =
      c.req.method === "DELETE"
        ? !ids.some((id) => current.has(id))
        : ids.every((id) => current.has(id)) &&
          (c.req.method === "POST" || unique.size === current.size);
    if (unchanged) return c.body(null, 204);
    const guard = "SELECT id FROM workspaces WHERE id=? AND revision=? AND delete_token IS NULL";
    const batch = [db.prepare(guard).bind(row.id, row.revision)];
    if (c.req.method !== "POST") {
      batch.push(
        db
          .prepare(`DELETE FROM remote_state_consumers WHERE producer_id IN (${guard})
        AND consumer_id ${c.req.method === "PATCH" ? "NOT" : ""} IN (SELECT value FROM json_each(?))`)
          .bind(row.id, row.revision, requested),
      );
    }
    if (c.req.method !== "DELETE") {
      batch.push(
        db
          .prepare(`INSERT OR IGNORE INTO remote_state_consumers(producer_id,consumer_id)
        SELECT p.id, c.value FROM (${guard}) p, json_each(?) c`)
          .bind(row.id, row.revision, requested),
      );
    }
    batch.push(
      db
        .prepare(
          `UPDATE workspaces SET settings=json_set(settings,'$.managed',json(?)), revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (${guard})`,
        )
        .bind(JSON.stringify(!dashboard(c)), row.id, row.revision),
    );
    const result = await db.batch(batch);
    if (!result[0].results.length) fail(409, "Workspace changed. Read it again.");
    return c.body(null, 204);
  });
}

export function registerDirectory(app: App) {
  registerOrg(app);
  registerProjects(app);
  registerWorkspaces(app);
  registerTags(app);
  registerConsumers(app);
}

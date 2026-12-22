import { dashboard, requireEditable } from "../ownership";
import { audit } from "../events";
import { can, requirePermission } from "../identity";
import { fail, id, json, type Ctx, type Row } from "../platform";
import { boolAttr, data, object, page, resource, stringAttr } from "./json";
import { requirePlanReach, requireReach, type Assigned } from "./reach";
import { readVariables, variableResource, variableSet } from "./values";

type Target = "projects" | "workspaces";
interface Attached {
  id: string;
  name: string;
}
interface VariableSet {
  managed: number;
  id: string;
  name: string;
  description: string;
  parent_project_id: string | null;
  global: number;
  priority: number;
  revision: string;
  projects: Attached[];
  workspaces: Attached[];
}

function targets(type: Target) {
  return `(SELECT json_group_array(json_object('id',t.id,'name',t.name))
    FROM variable_set_${type} a JOIN ${type} t ON t.id=a.target_id WHERE a.set_id=s.id) AS ${type}`;
}

async function sets(c: Ctx, setId?: string) {
  const { results } = await c.var.db
    .prepare(`SELECT s.*, ${targets("projects")}, ${targets("workspaces")}
    FROM variable_sets s WHERE ? IS NULL OR s.id=? ORDER BY s.name,s.id`)
    .bind(setId ?? null, setId ?? null)
    .all<Omit<VariableSet, Target> & Record<Target, string>>();
  return results.map((s) => ({
    ...s,
    projects: JSON.parse(s.projects) as Attached[],
    workspaces: JSON.parse(s.workspaces) as Attached[],
  }));
}

// The owning project controls the set itself. Assigning a set also requires
// permission on the destination. An attachment never changes the owner.
async function permitted(c: Ctx, parent: string | null, write: boolean) {
  const { principal } = c.var;
  if (parent)
    return can(
      c.env,
      principal,
      write ? "variable-sets:write" : "variable-sets:read",
      undefined,
      parent,
    );
  if (!write && principal.kind === "management") return can(c.env, principal, "variable-sets:read");
  return can(c.env, principal, "owner");
}

export async function getSet(c: Ctx, setId: string, write: boolean) {
  const [set] = await sets(c, setId);
  if (!set) fail(404, "Variable set not found");
  if (!(await permitted(c, set.parent_project_id, write))) fail(403, "Variable set access denied");
  return set;
}

function checkOrg(c: Ctx) {
  if (c.req.param("org") !== c.env.ORG_NAME) fail(404, "Organization not found");
}

async function present(c: Ctx, items: VariableSet[], status = 200, meta?: Row) {
  const include = new Set(c.req.queries("include")?.flatMap((s) => s.split(",")));
  const included = new Map<string, Row>();
  const resources = [];
  let bytes = 0;
  for (const s of items) {
    const { name, description } = s;
    const organization = { data: { type: "organizations", id: c.env.ORG_NAME } };
    const relation = (type: Target) => ({
      data: s[type].map(({ id, name }) => {
        if (include.has(type)) included.set(id, { type, id, attributes: { name } });
        return { type, id };
      }),
    });
    const parent = s.parent_project_id
      ? { data: { type: "projects", id: s.parent_project_id } }
      : organization;
    const relationships: Row = {
      organization,
      parent,
      projects: relation("projects"),
      workspaces: relation("workspaces"),
      stacks: { data: [] },
    };
    if (include.has("vars")) {
      const { variables } = await readVariables(c.env, s.id);
      relationships.vars = {
        data: variables.map((variable) => {
          const resource = variableResource(s.id, variable);
          bytes += new TextEncoder().encode(JSON.stringify(resource)).length;
          if (bytes > 4 * 1024 * 1024) fail(413, "Choose a smaller page to include variables");
          included.set(variable.id, resource);
          return { type: "vars", id: variable.id };
        }),
      };
    } else {
      relationships.vars = { data: await variableSet(c.env, s.id).variableRefs() };
    }
    resources.push({
      type: "varsets",
      id: s.id,
      attributes: {
        "iac-managed": !!s.managed,
        name,
        description,
        global: !!s.global,
        priority: !!s.priority,
      },
      relationships,
    });
  }
  if (include.has("vars") && items.length)
    await audit(
      c.env,
      c.var.principal,
      "var.read",
      items.length === 1 ? items[0].id : c.env.ORG_NAME,
    );
  return json(meta ? resources : resources[0], status, {
    ...(meta ? { meta } : {}),
    ...(included.size ? { included: [...included.values()] } : {}),
  });
}

export async function listSets(c: Ctx) {
  const workspaceId = c.req.param("workspaceId");
  const projectId = c.req.param("projectId");
  if (!workspaceId && !projectId) checkOrg(c);
  let project = projectId;
  let bootstrap = false;
  let showInherited = !!workspaceId;
  if (workspaceId) {
    await requirePermission(c, "variables:read", workspaceId);
    const ws =
      (await c.var.db
        .prepare("SELECT project_id,bootstrap FROM workspaces WHERE id=? AND delete_token IS NULL")
        .bind(workspaceId)
        .first<{ project_id: string; bootstrap: number }>()) ?? fail(404, "Workspace not found");
    project = ws.project_id;
    bootstrap = !!ws.bootstrap;
  } else if (projectId) {
    await requirePermission(c, "variable-sets:read", undefined, projectId);
    // Project set readers must not gain access to organization-owned values.
    showInherited = await can(c.env, c.var.principal, "admin", undefined, projectId);
    if (!(await c.var.db.prepare("SELECT 1 FROM projects WHERE id=?").bind(projectId).first()))
      fail(404, "Project not found");
  }
  const visible = [];
  const access = new Map<string | null, boolean>();
  const query = c.req.query("q")?.toLowerCase();
  for (const s of await sets(c)) {
    if (query && !s.name.toLowerCase().includes(query)) continue;
    if (
      project &&
      !s.global &&
      (bootstrap || !s.projects.some((p) => p.id === project)) &&
      !s.workspaces.some((w) => w.id === workspaceId)
    )
      continue;
    const owner = s.parent_project_id;
    if (owner && project && (owner !== project || bootstrap)) continue;
    if (!access.has(owner)) access.set(owner, await permitted(c, owner, false));
    if (access.get(owner)) visible.push(s);
    else if (showInherited) {
      visible.push({
        ...s,
        projects: s.projects.filter((p) => p.id === project),
        workspaces: s.workspaces.filter((w) => w.id === workspaceId),
      });
    }
  }
  const { items, meta } = page(c, visible);
  const response = await present(c, items, 200, meta);
  // A move during a multi-actor read must not expose the other project's sets.
  if (workspaceId) await requirePermission(c, "variables:read", workspaceId, project);
  return response;
}

export async function readSet(c: Ctx) {
  return present(c, [await getSet(c, c.req.param("setId")!, false)]);
}

function parentProject(c: Ctx, relationships: Row) {
  if (relationships.parent === undefined) return null;
  const parent = object(object(relationships.parent).data);
  if (parent.type === "organizations" && parent.id === c.env.ORG_NAME) return null;
  if (parent.type === "projects" && typeof parent.id === "string" && parent.id.startsWith("prj-"))
    return parent.id;
  fail(422, "Invalid variable set parent");
}

function links(type: Target, value: unknown) {
  if (!Array.isArray(value)) fail(422, "Expected a list of resources");
  return [
    ...new Set(
      value.map((item) => {
        const ref = object(item);
        if (ref.type !== type || typeof ref.id !== "string" || !ref.id)
          fail(422, "Invalid relationship");
        return ref.id;
      }),
    ),
  ];
}

async function authorizeTargets(c: Ctx, parent: string | null, type: Target, ids: string[]) {
  for (const id of ids) {
    if (type === "projects") {
      if (parent && id !== parent) fail(422, "Variable set belongs to another project");
      await requirePermission(c, "admin", undefined, id);
    } else {
      await requirePermission(c, "variables", id, parent ?? undefined);
    }
  }
}

// A plan in a workspace can read every secret of its sets. The right to edit a
// set does not include reading them, so sharing them needs a project admin.
async function authorizeSecrets(c: Ctx, s: VariableSet, workspaces: string[]) {
  if (!s.parent_project_id || workspaces.every((id) => s.workspaces.some((w) => w.id === id)))
    return;
  if (await can(c.env, c.var.principal, "admin", undefined, s.parent_project_id)) return;
  if ((await readVariables(c.env, s.id)).variables.some((v) => v.sensitive))
    fail(403, "Only a project admin can attach a variable set that contains sensitive variables");
}

// An environment variable needs the right to plan wherever a change can decide
// which stored value wins: on every destination when the set is deleted or its
// name or priority changes, and on each destination it leaves. A new destination
// always needs it. Values change without a new set revision, so reading them
// could miss one that is saved at the same time.
type Ranked = Assigned & Pick<VariableSet, "name" | "priority">;
async function authorizeEnvironment(c: Ctx, old?: VariableSet, next?: Ranked) {
  const hasEnvironment =
    old && (await readVariables(c.env, old.id)).variables.some((v) => v.category === "env");
  const kept = next && next.name === old?.name && next.priority === old.priority;
  if (hasEnvironment && !kept) return requirePlanReach(c, next ? [old, next] : [old]);
  const without = (from: Assigned, other?: Assigned) => {
    const missing = (type: Target) =>
      from[type].filter(({ id }) => !other?.[type].some((t) => t.id === id));
    return { ...from, projects: missing("projects"), workspaces: missing("workspaces") };
  };
  await requirePlanReach(c, [
    ...(next ? [without(next, old)] : []),
    ...(hasEnvironment ? [without(old, next)] : []),
  ]);
}

function storageError(e: unknown): never {
  if (e instanceof Error && /constraint failed|Variable set project mismatch/i.test(e.message))
    fail(422, "Duplicate name or invalid variable set relationship");
  throw e;
}

// A fresh token gates every statement following the conditional directory
// write. A failed CAS cannot remove another request's attachments.
async function save(
  c: Ctx,
  s: Omit<VariableSet, Target>,
  expected: string | undefined,
  replace: Partial<Record<Target, string[]>>,
) {
  const db = c.var.db;
  requireEditable(c, s.managed);
  const args = [
    Number(!dashboard(c)),
    s.name,
    s.description,
    s.global,
    s.priority,
    s.revision,
    s.id,
  ];
  const statements = [
    expected
      ? db
          .prepare(
            "UPDATE variable_sets SET managed=?,name=?, description=?, global=?, priority=?, revision=? WHERE id=? AND revision=?",
          )
          .bind(...args, expected)
      : db
          .prepare(
            "INSERT INTO variable_sets(managed,name,description,global,priority,revision,id,parent_project_id) VALUES(?,?,?,?,?,?,?,?)",
          )
          .bind(...args, s.parent_project_id),
  ];
  for (const type of ["workspaces", "projects"] as const) {
    const ids = replace[type];
    if (!ids) continue;
    statements.push(
      db
        .prepare(
          `DELETE FROM variable_set_${type} WHERE set_id IN (SELECT id FROM variable_sets WHERE id=? AND revision=?)`,
        )
        .bind(s.id, s.revision),
      db
        .prepare(`INSERT INTO variable_set_${type}(set_id,target_id)
        SELECT s.id,j.value FROM variable_sets s, json_each(?) j WHERE s.id=? AND s.revision=?`)
        .bind(JSON.stringify(ids), s.id, s.revision),
    );
  }
  const [result] = await db.batch(statements).catch(storageError);
  return result.meta.changes === 1;
}

export async function writeSet(c: Ctx) {
  const setId = c.req.param("setId");
  if (!setId) checkOrg(c);
  const { attributes: a, relationships: r } = await resource(c, "varsets", setId);
  const old = setId ? await getSet(c, setId, true) : undefined;
  const parent = old ? old.parent_project_id : parentProject(c, r);
  if (!old && !(await permitted(c, parent, true))) fail(403, "Variable set access denied");
  if (old && r.parent !== undefined && parentProject(c, r) !== parent)
    fail(422, "Cannot change variable set owner");
  if (r.stacks !== undefined) fail(422, "Stacks are unsupported");
  const name = stringAttr(a, "name", old?.name ?? "", 256);
  if (!name.trim()) fail(422, "Name is required");
  const global = boolAttr(a, "global", !!old?.global);
  if (parent && global) fail(422, "Project-owned sets cannot be global");
  const replace: Partial<Record<Target, string[]>> = {};
  for (const type of ["workspaces", "projects"] as const) {
    if (r[type] === undefined && !global) continue;
    const ids = r[type] === undefined ? [] : links(type, object(r[type]).data);
    if (global && ids.length) fail(422, "Global sets cannot have attachments");
    await authorizeTargets(c, parent, type, [
      ...new Set([...ids, ...(old?.[type] ?? []).map((t) => t.id)]),
    ]);
    if (old && type === "workspaces") await authorizeSecrets(c, old, ids);
    replace[type] = ids;
  }
  const assigned = (type: Target) => replace[type]?.map((id) => ({ id })) ?? old?.[type] ?? [];
  const next = {
    parent_project_id: parent,
    projects: assigned("projects"),
    workspaces: assigned("workspaces"),
  };
  await requireReach(c, old ? [old, next] : [next], "variables");
  const value = {
    managed: old?.managed ?? 0,
    id: setId ?? id("varset"),
    name,
    description: stringAttr(a, "description", old?.description ?? "", 1024),
    global: Number(global),
    priority: Number(boolAttr(a, "priority", !!old?.priority)),
    parent_project_id: parent,
    revision: crypto.randomUUID(),
  };
  await authorizeEnvironment(c, old, { ...value, ...next });
  if (!(await save(c, value, old?.revision, replace))) fail(409, "Variable set changed");
  return present(c, [await getSet(c, value.id, false)], old ? 200 : 201);
}

export async function attach(c: Ctx, type: Target) {
  const targetIds = links(type, await data(c));
  for (let attempt = 0; attempt < 16; attempt++) {
    const s = await getSet(c, c.req.param("setId")!, true);
    if (s.global) fail(422, "Global sets cannot have attachments");
    await authorizeTargets(c, s.parent_project_id, type, targetIds);
    if (type === "workspaces" && c.req.method === "POST") await authorizeSecrets(c, s, targetIds);
    const ids = new Set(s[type].map((t) => t.id));
    for (const id of targetIds) {
      if (c.req.method === "POST") ids.add(id);
      else ids.delete(id);
    }
    const next = { ...s, [type]: [...ids].map((id) => ({ id })) };
    await requireReach(c, [s, next], "variables");
    await authorizeEnvironment(c, s, next);
    if (await save(c, { ...s, revision: crypto.randomUUID() }, s.revision, { [type]: [...ids] }))
      return c.body(null, 204);
  }
  fail(409, "Concurrent attachment changes");
}

export async function deleteSet(c: Ctx) {
  const s = await getSet(c, c.req.param("setId")!, true);
  requireEditable(c, s.managed);
  await requireReach(c, [s], "variables");
  await authorizeEnvironment(c, s);
  const result = await c.var.db
    .prepare("DELETE FROM variable_sets WHERE id=? AND revision=?")
    .bind(s.id, s.revision)
    .run();
  if (result.meta.changes === 0) fail(409, "Variable set changed");
  await variableSet(c.env, s.id).retire();
  return c.body(null, 204);
}

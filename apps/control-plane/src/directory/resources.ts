import { permissions, requirePermission, type visibility } from "../identity";
import {
  fail,
  json,
  workspace,
  type Ctx,
  type Env,
  type Permission,
  type Principal,
  type Row,
} from "../platform";
import { phaseResource, runResource } from "../runs";
import { sameActor, stateVersionResource, workspaceOutputs } from "../state";
import { workspaceVariableRefs } from "../variables";
import { bootstrapName, defaultProject, legacyTag, tagId, type Settings, type Tag } from "./input";
import { entry, info, select, type Entry } from "./store";

function ref(type: string, id: string) {
  return { type, id };
}
function refs(items: Row[]) {
  return items.map(({ type, id }) => ({ type, id }));
}

export async function organization(c: Ctx) {
  await requirePermission(c, "read");
  const settings = await c.var.db.prepare("SELECT * FROM organization_settings").first();
  const allowed = await permissions(c.env, c.var.principal);
  return {
    ...ref("organizations", c.env.ORG_NAME),
    attributes: {
      name: c.env.ORG_NAME,
      "iac-managed": !!settings!.managed,
      email: c.env.OWNER_EMAIL,
      "created-at": settings!.created_at,
      "external-id": c.env.ORG_NAME,
      "default-execution-mode": settings!.execution_mode,
      "allow-force-delete-workspaces": true,
      "user-tokens-enabled": true,
      permissions: {
        "can-create-project": allowed.has("admin"),
        "can-create-team": allowed.has("manage-teams"),
        "can-create-workspace": allowed.has("create-workspaces"),
        "can-update": allowed.has("admin"),
        "can-update-api-token": allowed.has("tokens"),
      },
    },
    relationships: { "default-project": { data: ref("projects", defaultProject) } },
  };
}

export function flatTag(tag: Tag) {
  return { ...ref("tags", tagId(tag.key)), attributes: { name: tag.key } };
}

export function bindings(row: Entry, effective: boolean) {
  const s: Settings = JSON.parse(row.settings);
  const inherited: Tag[] =
    effective && row.project_settings ? JSON.parse(row.project_settings).tags : [];
  const tags = [...inherited.filter((t) => !s.tags.some((u) => u.key === t.key)), ...s.tags];
  const type = effective ? "effective-tag-bindings" : "tag-bindings";
  return tags.map((tag) => ({
    ...ref(type, row.id + "-" + tagId(tag.key)),
    attributes: tag,
    ...(inherited.includes(tag)
      ? {
          links: { "inherited-from": "/api/v2/projects/" + row.project_id },
          relationships: { "inherited-from": { data: ref("projects", row.project_id!) } },
        }
      : {}),
  }));
}

function projectResource(row: Entry, env: Env, browserPermissions?: Set<Permission>) {
  const reserved = env.TERROIR_INSTALL_ID && row.name === bootstrapName;
  const s: Settings = JSON.parse(row.settings);
  return {
    ...ref("projects", row.id),
    attributes: {
      name: row.name,
      revision: browserPermissions ? row.revision : undefined,
      permissions: browserPermissions && {
        "can-update": browserPermissions.has("settings") && !reserved,
        "can-create-workspace": browserPermissions.has("create-workspaces"),
        "can-move-workspaces": browserPermissions.has("move-workspaces"),
        "can-destroy":
          browserPermissions.has("delete-project") && row.id !== defaultProject && !reserved,
      },
      description: s.description,
      "iac-managed": s.managed,
      "created-at": row.created_at,
      "updated-at": row.updated_at,
      "default-execution-mode": s.mode ?? row.execution_mode,
      "setting-overwrites": {
        "default-execution-mode": s.mode !== null,
        "default-agent-pool": false,
      },
    },
    relationships: { organization: { data: ref("organizations", env.ORG_NAME) } } as Row,
  };
}

function workspacePermissions(allowed: Set<Permission>) {
  const admin = allowed.has("admin");
  return {
    "can-force-unlock": admin,
    "can-lock": allowed.has("lock"),
    "can-unlock": allowed.has("lock"),
    "can-queue-run": allowed.has("plan"),
    "can-queue-apply": allowed.has("apply"),
    "can-queue-destroy": allowed.has("apply"),
    "can-read-settings": allowed.has("read"),
    "can-update": allowed.has("settings"),
    "can-read-state-versions": allowed.has("state:read"),
    "can-read-variable": allowed.has("variables:read"),
    "can-update-variable": allowed.has("variables"),
  };
}

async function workspaceData(
  env: Env,
  row: Entry,
  allowed: Set<Permission>,
  standalone: boolean,
  browser?: Principal,
) {
  const ws = info(row);
  const { head, locked, holder, reason, manualLockId, activity } = await workspace(
    env,
    ws.id,
  ).overview(allowed.has("runs:read"));
  const currentRun = activity?.runId ?? null;
  const holderRef = holder
    ? ref(
        holder.kind === "team" ? "teams" : holder.kind === "executor" ? "runs" : "users",
        holder.id,
      )
    : null;
  const permissions = workspacePermissions(allowed);
  if (ws.bootstrap && env.TERROIR_INSTALL_ID) permissions["can-update"] = false;
  if (browser) {
    permissions["can-unlock"] &&= !!(manualLockId && holder && sameActor(holder, browser));
    permissions["can-force-unlock"] &&= !!manualLockId;
  }
  const names = ws.tags.filter(legacyTag);
  const related: Row = {
    organization: { data: ref("organizations", env.ORG_NAME) },
    project: { data: ref("projects", ws.projectId) },
    "current-state-version": {
      data: head && allowed.has("state:read") ? ref("state-versions", head.id) : null,
    },
    "current-run": { data: currentRun ? ref("runs", currentRun) : null },
    "current-configuration-version": {
      data: activity?.configurationId
        ? ref("configuration-versions", activity.configurationId)
        : null,
    },
    "locked-by": { data: holderRef },
    tags: { data: refs(names.map(flatTag)) },
  };
  const resource = {
    ...ref("workspaces", ws.id),
    attributes: {
      name: ws.name,
      revision: browser ? row.revision : undefined,
      description: ws.description,
      "created-at": row.created_at,
      "updated-at": row.updated_at,
      "iac-managed": ws.managed,
      "terraform-version": ws.terraformVersion,
      "working-directory": ws.workingDirectory,
      "execution-mode": ws.executionMode,
      operations: ws.executionMode === "remote",
      "setting-overwrites": { "execution-mode": ws.mode !== null, "agent-pool": ws.mode !== null },
      "auto-apply": ws.autoApply,
      "auto-apply-run-trigger": ws.autoApplyRunTrigger,
      "speculative-enabled": ws.speculativeEnabled,
      "queue-all-runs": ws.queueAllRuns,
      "file-triggers-enabled": ws.fileTriggersEnabled,
      "vcs-repo": null,
      // The runner serves text logs. Its embedded workspace advertises that format.
      "structured-run-output-enabled": standalone && ws.structuredRunOutputEnabled,
      "assessments-enabled": ws.assessmentsEnabled,
      "drift-status": row.drift_status ?? "unknown",
      "last-checked-at": row.last_checked_at,
      "drift-run-id": allowed.has("runs:read") ? row.drift_run_id : null,
      "global-remote-state": ws.globalRemoteState,
      "project-remote-state": ws.projectRemoteState,
      "source-name": ws.sourceName,
      "source-url": ws.sourceUrl,
      source: ws.managed ? "terraform" : "tfe-api",
      "allow-destroy-plan": ws.allowDestroyPlan,
      "can-queue-destroy-plan": ws.allowDestroyPlan && permissions["can-queue-destroy"],
      locked,
      "lock-reason": reason,
      "lock-holder-name": browser ? holder?.name : undefined,
      "lock-id":
        browser && (permissions["can-unlock"] || permissions["can-force-unlock"])
          ? manualLockId
          : undefined,
      "resource-count": head?.resourceCount ?? 0,
      "workspace-kpis-runs-count": activity?.runCount,
      "tag-names": names.map((t) => t.key),
      actions: { "is-destroyable": !locked && (head?.resourceCount ?? 0) === 0 && !ws.bootstrap },
      permissions: {
        ...permissions,
        "can-move": browser ? allowed.has("move-workspaces") && !ws.bootstrap : undefined,
        "can-read-gateway": browser ? allowed.has("admin") : undefined,
        "can-manage-sharing": allowed.has("admin") && !ws.bootstrap,
        "can-destroy": allowed.has("delete-workspace") && !ws.bootstrap,
        "can-force-delete": allowed.has("delete-workspace") && !ws.bootstrap,
      },
    },
    relationships: related,
    links: {
      self: `/api/v2/organizations/${encodeURIComponent(env.ORG_NAME)}/workspaces/${encodeURIComponent(ws.name)}`,
      "self-html": `/app/${encodeURIComponent(env.ORG_NAME)}/workspaces/${encodeURIComponent(ws.name)}`,
    },
  };
  return { resource, currentRun, head, holderRef, holder };
}

export async function workspaceResource(
  env: Env,
  id: string,
  principal?: Principal,
  browser = false,
): Promise<Row> {
  const row = await env.DB.withSession("first-primary")
    .prepare(select("workspaces") + " WHERE d.id=?")
    .bind(id)
    .first<Entry>();
  if (!row) fail(404, "Workspace not found.");
  const allowed = principal
    ? await permissions(env, principal, id, row.project_id)
    : new Set<Permission>();
  if (principal && (principal.kind === "executor" || !allowed.has("read")))
    fail(404, "Workspace not found.");
  return (await workspaceData(env, row, allowed, false, browser ? principal : undefined)).resource;
}

export async function present(
  c: Ctx,
  records: Entry | Entry[],
  status = 200,
  meta?: Row,
  visible?: Awaited<ReturnType<typeof visibility>>,
) {
  const single = !Array.isArray(records);
  const paths = new Set(
    new URL(c.req.url).searchParams
      .getAll("include")
      .flatMap((v) => v.replaceAll("_", "-").split(",")),
  );
  const wants = (key: string) => [...paths].some((p) => p === key || p.startsWith(key + "."));
  const included = new Map<string, Row>();
  const parents = new Map<string, Promise<Entry>>();
  function include(resource: Row) {
    const key = resource.type + ":" + resource.id;
    if (!included.has(key)) included.set(key, resource);
    return included.get(key)!;
  }
  const p = c.var.principal,
    env = c.env;
  const browser = new URL(c.req.url).pathname.startsWith("/api/internal/v2/");
  async function projectAccess(id: string) {
    const allowed = visible
      ? visible.projectPermissions.get(id)
      : await permissions(env, p, undefined, id);
    if (!allowed?.has("read")) {
      c.set("requiredPermission", "read");
      fail(404, "Resource not found");
    }
    return browser ? allowed : undefined;
  }
  async function sharedOutputs(row: Entry, rels: Row) {
    // tfe_outputs derives its resource ID from both names even when
    // include=outputs is the only permitted projection.
    const org = ref("organizations", env.ORG_NAME);
    rels.organization = { data: org };
    if (!wants("organization") && !wants("project.organization"))
      include({ ...org, attributes: { name: env.ORG_NAME } });
    const outputs = await workspaceOutputs(env, row.id, p);
    rels.outputs = { data: refs(outputs) };
    outputs.forEach(include);
  }
  const data = await Promise.all(
    (single ? [records] : records).map(async (row) => {
      let resource;
      if (row.project_id) {
        const allowed =
          visible?.workspacePermissions.get(row.id) ??
          (await permissions(env, p, row.id, row.project_id));
        if (p.kind === "executor" || !allowed.has("read")) {
          if (single && paths.size === 1 && paths.has("outputs") && allowed.has("outputs")) {
            const relationships = {};
            await sharedOutputs(row, relationships);
            return { ...ref("workspaces", row.id), attributes: { name: row.name }, relationships };
          }
          fail(404, "Workspace not found.");
        }
        const ws = await workspaceData(env, row, allowed, true, browser ? p : undefined);
        resource = ws.resource;
        const rels = resource.relationships;
        if (single && allowed.has("variables:read"))
          rels.vars = { data: await workspaceVariableRefs(env, row.id) };
        if (wants("outputs")) {
          if (!allowed.has("outputs")) fail(403, "Output permission required.");
          await sharedOutputs(row, rels);
        }
        if (wants("current-state-version")) {
          if (!allowed.has("state:read")) fail(403, "State read permission required.");
          if (ws.head) include(await stateVersionResource(env, ws.head.id, p));
        }
        if (wants("current-run")) {
          if (!allowed.has("runs:read")) fail(403, "Run read permission required.");
          if (ws.currentRun) {
            const current = include(await runResource(env, ws.currentRun, p));
            if (wants("current-run.plan"))
              include(await phaseResource(env, ws.currentRun, p, "plan"));
            if (
              wants("current-run.apply") &&
              (current.relationships as { apply?: { data: unknown } }).apply?.data
            )
              include(await phaseResource(env, ws.currentRun, p, "apply"));
          }
        }
        if (wants("locked-by") && ws.holderRef && ws.holder)
          include({ ...ws.holderRef, attributes: { name: ws.holder.name } });
        if (wants("project")) {
          const projectPermissions = await projectAccess(row.project_id);
          if (!parents.has(row.project_id))
            parents.set(row.project_id, entry(c, "projects", row.project_id));
          const parent = await parents.get(row.project_id)!;
          const project = include(projectResource(parent, env, projectPermissions));
          if (wants("project.effective-tag-bindings")) {
            const tags = bindings(parent, true);
            (project.relationships as Row)["effective-tag-bindings"] = { data: refs(tags) };
            tags.forEach(include);
          }
        }
        if (wants("tags")) info(row).tags.filter(legacyTag).map(flatTag).forEach(include);
      } else {
        resource = projectResource(row, env, await projectAccess(row.id));
      }
      for (const type of ["tag-bindings", "effective-tag-bindings"]) {
        if (!wants(type)) continue;
        const tags = bindings(row, type === "effective-tag-bindings");
        resource.relationships[type] = { data: refs(tags) };
        tags.forEach(include);
      }
      return resource;
    }),
  );
  if (data.length && (wants("organization") || wants("project.organization")))
    include(await organization(c));
  return json(single ? data[0] : data, status, { meta, included: [...included.values()] });
}

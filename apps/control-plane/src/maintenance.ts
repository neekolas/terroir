import { requirePermission } from "./identity";
import { fail, workspace, type Env, type App, type Ctx } from "./platform";
import { parse } from "./state/snapshot";
import { readBounded } from "./state/uploads";
import { activeUpgrade, gate, type Gate } from "./state/gate";
import { registerUpgrade } from "./upgrade";

export { maintenanceEnabled } from "./state/gate";

const PAGE = 200;
const primary = (env: Env) => env.DB.withSession("first-primary");

async function toggle(env: Env, enabled: boolean) {
  const row = await primary(env)
    .prepare(`UPDATE deployment_gate SET
      through_id = CASE WHEN enabled = ?1 THEN through_id ELSE '' END,
      checked = CASE WHEN enabled = ?1 THEN checked ELSE 0 END,
      revision = revision + (enabled != ?1), enabled = ?1
      WHERE singleton = 1 AND active_upgrade IS NULL RETURNING *`)
    .bind(+enabled)
    .first<Gate>();
  if (!row) fail(409, "Finish the active upgrade before changing maintenance");
  return row;
}

async function inspect(env: Env, workspaceId: string) {
  try {
    const blocker = await workspace(env, workspaceId).deploymentBlocker();
    return blocker && { workspaceId, ...blocker };
  } catch {
    return { workspaceId, reason: "unavailable" };
  }
}

async function status(env: Env, start: Gate) {
  const enabled = !!start.enabled;
  const { results } = await primary(env)
    .prepare("SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT ?")
    .bind(start.through_id, PAGE + 1)
    .all<{ id: string }>();
  const partial = results.length > PAGE;
  const page = results.slice(0, PAGE);
  const blockers = [];
  for (let i = 0; i < page.length; i += 6) {
    const rows = await Promise.all(page.slice(i, i + 6).map(({ id }) => inspect(env, id)));
    for (const row of rows) if (row) blockers.push(row);
  }

  const upgrade = activeUpgrade(env, start);
  // A parked plan can own the queue without an executing writer. The
  // upgrade needs a vacant bootstrap workspace, including on a resumed scan.
  if (upgrade?.phase === "draining" && !partial && !blockers.length) {
    const store = workspace(env, upgrade.workspaceId);
    if (await store.busy())
      blockers.push({ workspaceId: upgrade.workspaceId, reason: "bootstrap-busy" });
  }

  // The gate was committed before enumeration. A workspace created after
  // that point cannot start a writer, even if its ID sorts before our cursor.
  // Never advance past a failed inspection or a live writer.
  const checked = start.checked + page.length;
  if (enabled && partial && !blockers.length) {
    await primary(env)
      .prepare(`UPDATE deployment_gate SET through_id = ?, checked = ?
         WHERE singleton = 1 AND enabled = 1 AND revision = ? AND through_id = ?`)
      .bind(page[page.length - 1].id, checked, start.revision, start.through_id)
      .run();
  }
  if ((await gate(env)).revision !== start.revision) fail(409, "Maintenance changed during scan");
  return {
    enabled,
    revision: start.revision,
    ready: enabled && !partial && !blockers.length,
    partial,
    checked,
    blockers,
  };
}

async function maintenance(c: Ctx) {
  const actor = c.var.principal;
  if (actor.kind !== "user" || !actor.owner) fail(403, "Organization owner required");
  const body = c.req.method === "PUT" ? parse(await readBounded(c.req.raw, 1024)) : null;
  await requirePermission(c, "owner");
  if (!body) return c.json(await status(c.env, await gate(c.env)));
  if (typeof body.enabled !== "boolean") fail(422, "Set enabled to true or false");
  return c.json(await status(c.env, await toggle(c.env, body.enabled)));
}

export function registerMaintenance(app: App) {
  registerUpgrade(app, status);
  app.on(["GET", "PUT"], "/api/v1/admin/maintenance", maintenance);
}

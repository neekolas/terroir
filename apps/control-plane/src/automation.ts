import { pageMeta } from "@terroir/tfe-protocol";
import {
  next,
  scheduleStep,
  claimSlot,
  completeSlot,
  claimDelivery,
  acknowledgeDelivery,
  delayDelivery,
  retryDelivery,
  deliveryStep,
  type ScheduleClock,
  type Delivery,
} from "./automation/lifecycle";
import {
  ApiError,
  fail,
  id,
  json,
  run,
  workspace,
  type App,
  type Ctx,
  type Env,
  type Row,
} from "./platform";
import { requirePermission, visibility } from "./identity";
import { terminal } from "./runs/model";
import { startSystemRun, sweepRuns } from "./runs";
import { workspaceResource } from "./directory";

interface Schedule extends ScheduleClock {
  id: string;
  name: string;
  bootstrap: number;
  failures: number;
  status: string;
  last_checked_at: string | null;
  run_id: string | null;
  last_attempt_run_id: string | null;
  drifted_at: string | null;
  auto_apply: number;
  revision: number;
}
const schedules =
  "SELECT w.id,w.name,w.bootstrap,w.assessments_enabled enabled,s.* FROM workspaces w JOIN schedules s ON s.workspace_id=w.id WHERE w.delete_token IS NULL";
function present(s: Schedule, runs = true) {
  return {
    id: s.id,
    name: s.name,
    enabled: !!s.enabled,
    cron: s.cron,
    paused: !!s.paused,
    failures: s.failures,
    status: s.status,
    lastCheckedAt: s.last_checked_at,
    runId: runs ? s.run_id : null,
    lastAttemptRunId: runs ? s.last_attempt_run_id : null,
    driftedAt: s.drifted_at,
    scheduledCron: s.scheduled_cron,
    autoApply: !!s.auto_apply,
  };
}
async function get(c: Ctx) {
  const ws = c.req.param("workspaceId")!;
  await requirePermission(c, "settings", ws);
  const s = await c.var.db
    .prepare(schedules + " AND w.id=?")
    .bind(ws)
    .first<Schedule>();
  if (!s) fail(404, "Workspace not found");
  return s;
}
async function save(c: Ctx) {
  const s = await get(c);
  const browser = c.req.method === "PATCH";
  const reset = c.req.method === "DELETE";
  const input: Row = reset
    ? { enabled: false, paused: false, cron: "0 3 * * *", scheduledCron: null, autoApply: false }
    : await c.req.json();
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail(422, "Expected schedule settings");
  // A dialog captures the revision the reviewer saw. A declarative
  // Terraform PUT can omit it and still uses the SQL guard below.
  if ((browser || input.revision !== undefined) && input.revision !== s.revision)
    fail(409, "This schedule changed. Reopen it and review the current settings.");
  const v = { ...present(s), ...input };
  if (
    v.id !== s.id ||
    typeof v.enabled !== "boolean" ||
    typeof v.paused !== "boolean" ||
    typeof v.autoApply !== "boolean"
  )
    fail(422, "Invalid schedule settings");
  next(v.cron, Date.now() / 1000);
  if (v.scheduledCron !== null) next(v.scheduledCron, Date.now() / 1000);
  if (v.autoApply && !v.scheduledCron) fail(422, "Auto-apply requires a scheduled run");
  if (v.autoApply) await requirePermission(c, "apply", s.id);
  if (s.bootstrap && (v.enabled || v.scheduledCron))
    fail(403, "Bootstrap runs require owner review");
  const db = c.var.db;
  const [updated] = await db.batch([
    db
      .prepare(
        "UPDATE schedules SET cron=?,scheduled_cron=?,auto_apply=?,paused=?,failures=CASE WHEN paused AND NOT ? THEN 0 ELSE failures END,revision=revision+1,checked=CASE WHEN ? THEN unixepoch() ELSE checked END,run_checked=CASE WHEN ? THEN unixepoch() ELSE coalesce(run_checked,checked) END WHERE workspace_id=? AND revision=? AND pending_slot IS NULL",
      )
      .bind(
        v.cron,
        v.scheduledCron,
        +v.autoApply,
        +v.paused,
        +v.paused,
        Number(v.cron !== s.cron || !!s.paused !== v.paused),
        Number(
          v.scheduledCron !== s.scheduled_cron ||
            !!s.paused !== v.paused ||
            !!s.auto_apply !== v.autoApply,
        ),
        s.id,
        s.revision,
      ),
    db
      .prepare(
        "UPDATE workspaces SET settings=json_set(settings,'$.assessmentsEnabled',json(?)),revision=revision+1 WHERE id=? AND changes()=1",
      )
      .bind(JSON.stringify(v.enabled), s.id),
  ]);
  if (!updated.meta.changes) fail(409, "Schedule changed or a check is in progress");
  if (reset) return c.body(null, 204);
  const saved = await get(c);
  return c.json({ ...present(saved), ...(browser && { revision: saved.revision }) });
}

interface Edge {
  id: string;
  source: string;
  destination: string;
  source_name: string;
  destination_name: string;
  created: string;
  delivery_id: string | null;
  failure: string | null;
}
// Return one exhausted delivery per edge. A successful retry reveals the next
// failure, without exposing upstream run IDs or unbounded delivery history.
const edges = `SELECT e.*,s.name source_name,d.name destination_name,q.delivery_id,q.failure
  FROM run_triggers e JOIN workspaces s ON s.id=e.source JOIN workspaces d ON d.id=e.destination
  LEFT JOIN trigger_queue q ON q.rowid=(SELECT rowid FROM trigger_queue
    WHERE edge=e.id AND attempts>=5 ORDER BY retry,rowid LIMIT 1)`;
async function edge(c: Ctx, edgeId: string) {
  const e = await c.var.db
    .prepare(edges + " WHERE e.id=?")
    .bind(edgeId)
    .first<Edge>();
  if (!e) fail(404, "Run trigger not found");
  await requirePermission(c, "read", e.source);
  await requirePermission(c, "read", e.destination);
  return e;
}
function trigger(e: Edge) {
  const ref = (id: string) => ({ data: { id, type: "workspaces" } });
  return {
    id: e.id,
    type: "run-triggers",
    attributes: {
      "created-at": e.created,
      "sourceable-name": e.source_name,
      "workspace-name": e.destination_name,
      ...(e.delivery_id
        ? {
            "failed-delivery-id": e.delivery_id,
            "delivery-error": e.failure ?? "Delivery could not be confirmed.",
          }
        : {}),
    },
    relationships: { workspace: ref(e.destination), sourceable: ref(e.source) },
  };
}
async function include(c: Ctx, rows: Edge[]) {
  const requested = c.req.query("include")?.split(",") ?? [];
  const ids = new Set<string>();
  for (const e of rows) {
    if (requested.includes("workspace")) ids.add(e.destination);
    if (requested.includes("sourceable")) ids.add(e.source);
  }
  return Promise.all([...ids].map((id) => workspaceResource(c.env, id)));
}
function positive(value: string | undefined, fallback: number) {
  if (!value) return fallback;
  if (!/^[1-9]\d{0,6}$/.test(value)) fail(400, "Invalid page");
  return Number(value);
}
export function registerAutomation(app: App) {
  const path = "/api/v1/admin/schedules/:workspaceId";
  app.get(path, async (c) => c.json(present(await get(c))));
  app.put(path, save);
  app.delete(path, save);
  app.patch("/api/internal/drift/:workspaceId", save);
  app.get("/api/internal/drift", async (c) => {
    const visible = await visibility(c.env, c.var.principal);
    const { results } = await c.var.db.prepare(schedules + " ORDER BY w.name").all<Schedule>();
    return c.json({
      workspaces: results
        .filter((s) => visible.workspaceIds.has(s.id))
        .map((s) => ({
          ...present(s, visible.workspacePermissions.get(s.id)?.has("runs:read") ?? false),
          revision: s.revision,
        })),
    });
  });
  app.post("/api/internal/drift/:workspaceId/check", async (c) => {
    const ws = c.req.param("workspaceId");
    await requirePermission(c, "plan", ws);
    if (await workspace(c.env, ws).busy()) fail(409, "Workspace busy");
    const claim = id("manual");
    const db = c.var.db;
    const result = await db
      .prepare(
        "UPDATE schedules SET pending_slot=?,pending_kind='drift' WHERE workspace_id=? AND pending_slot IS NULL AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND bootstrap=0)",
      )
      .bind(claim, ws, ws)
      .run();
    if (!result.meta.changes) fail(409, "Drift check unavailable");
    const s = await db
      .prepare(schedules + " AND w.id=?")
      .bind(ws)
      .first<Schedule>();
    if (!s) fail(404, "Workspace not found");
    return c.json({ runId: await dispatch(c.env, s) }, 202);
  });
  app.post("/api/v2/workspaces/:workspaceId/run-triggers", async (c) => {
    const dest = c.req.param("workspaceId");
    const data = (
      await c.req.json<{
        data?: {
          type?: string;
          relationships?: { sourceable?: { data?: { type?: string; id?: string } } };
        };
      }>()
    )?.data;
    const source = data?.relationships?.sourceable?.data;
    if (
      data?.type !== "run-triggers" ||
      source?.type !== "workspaces" ||
      typeof source.id !== "string"
    )
      fail(422, "Expected a workspace source");
    await requirePermission(c, "settings", dest);
    await requirePermission(c, "read", source.id);
    const key = id("rt");
    // D1 serializes the recursive reachability check and insert as one write.
    const result = await c.var.db
      .prepare(
        "WITH RECURSIVE reach(node) AS (SELECT ? UNION SELECT e.destination FROM run_triggers e JOIN reach r ON e.source=r.node) " +
          "INSERT OR IGNORE INTO run_triggers SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM reach WHERE node=?) AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND bootstrap=0 AND delete_token IS NULL) AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND delete_token IS NULL)",
      )
      .bind(dest, key, source.id, dest, new Date().toISOString(), source.id, dest, source.id)
      .run();
    if (!result.meta.changes) fail(422, "Duplicate, circular or prohibited run trigger");
    return json(trigger(await edge(c, key)), 201);
  });
  app.get("/api/v2/workspaces/:workspaceId/run-triggers", async (c) => {
    const ws = c.req.param("workspaceId");
    const type = c.req.query("filter[run-trigger][type]");
    if (type !== "inbound" && type !== "outbound") fail(422, "Choose inbound or outbound triggers");
    await requirePermission(c, "read", ws);
    const visible = await visibility(c.env, c.var.principal);
    const field = type === "outbound" ? "source" : "destination";
    const { results } = await c.var.db
      .prepare(edges + " WHERE e." + field + "=? ORDER BY e.created,e.id")
      .bind(ws)
      .all<Edge>();
    const all = results.filter(
      (e) => visible.workspaceIds.has(e.source) && visible.workspaceIds.has(e.destination),
    );
    const page = positive(c.req.query("page[number]"), 1);
    const size = Math.min(100, positive(c.req.query("page[size]"), 20));
    const rows = all.slice((page - 1) * size, page * size);
    return json(rows.map(trigger), 200, {
      included: await include(c, rows),
      meta: pageMeta(page, size, all.length),
    });
  });
  app.get("/api/v2/run-triggers/:edgeId", async (c) => {
    const e = await edge(c, c.req.param("edgeId"));
    return json(trigger(e), 200, { included: await include(c, [e]) });
  });
  app.delete("/api/v2/run-triggers/:edgeId", async (c) => {
    const e = await edge(c, c.req.param("edgeId"));
    await requirePermission(c, "settings", e.destination);
    const removed = await c.var.db
      .prepare(`DELETE FROM run_triggers WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM trigger_queue WHERE edge=? AND claimed_until>unixepoch())`)
      .bind(e.id, e.id)
      .run();
    if (!removed.meta.changes) fail(409, "Delivery is in progress. Try again shortly.");
    return c.body(null, 204);
  });
  app.post("/api/internal/run-triggers/:edgeId/retry", async (c) => {
    const e = await edge(c, c.req.param("edgeId"));
    await requirePermission(c, "settings", e.destination);
    await requirePermission(c, "queue", e.destination);
    const body = await c.req.json<{ deliveryId?: string }>();
    if (!e.delivery_id || body?.deliveryId !== e.delivery_id)
      fail(409, "The failed delivery has changed. Refresh and try again.");
    if (await workspace(c.env, e.destination).recovery())
      fail(409, "Resolve the interrupted apply before retrying delivery.");
    const reset = await c.var.db
      .prepare(retryDelivery)
      .bind(e.id, e.delivery_id, e.source, e.destination)
      .run();
    if (!reset.meta.changes) fail(409, "Delivery unavailable or already retried.");
    return c.body(null, 202);
  });
}

function complete(
  db: D1DatabaseSession,
  ws: string,
  slot: string,
  runId: string | null,
  success: boolean,
  drift: boolean,
) {
  return db
    .prepare(completeSlot)
    .bind(+success, drift ? "drifted" : "healthy", new Date().toISOString(), runId, ws, slot);
}
export async function onRunComplete(
  env: Env,
  ws: string,
  runId: string,
  status: string,
  hasChanges: boolean,
  stateChanged: boolean,
  appliedAt?: string,
) {
  const db = env.DB.withSession("first-primary");
  const pending = await db
    .prepare("SELECT pending_slot FROM schedules WHERE workspace_id=? AND pending_run=?")
    .bind(ws, runId)
    .first<string>("pending_slot");
  if (pending)
    await complete(
      db,
      ws,
      pending,
      runId,
      ["applied", "planned_and_finished"].includes(status),
      hasChanges && status !== "applied",
    ).run();
  if (stateChanged && status === "applied") {
    await db
      .prepare(
        `INSERT OR IGNORE INTO trigger_queue(edge,upstream,destination_revision)
        SELECT e.id,?,d.revision FROM run_triggers e JOIN workspaces d ON d.id=e.destination
        JOIN workspaces s ON s.id=e.source WHERE e.source=? AND e.created<=?
        AND s.delete_token IS NULL AND d.delete_token IS NULL AND NOT d.bootstrap`,
      )
      .bind(runId, ws, appliedAt ?? new Date().toISOString())
      .run();
  }
}
async function dispatch(env: Env, s: Schedule) {
  const db = env.DB.withSession("first-primary");
  const slot = s.pending_slot!,
    kind = s.pending_kind!;
  try {
    const runId = await startSystemRun(
      env,
      s.id,
      kind,
      slot,
      kind === "scheduled" && !!s.auto_apply,
    );
    await db
      .prepare("UPDATE schedules SET pending_run=? WHERE workspace_id=? AND pending_slot=?")
      .bind(runId, s.id, slot)
      .run();
    return runId;
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500)
      await complete(db, s.id, slot, null, false, false).run();
    throw error;
  }
}

export async function tick(env: Env, at: number) {
  const db = env.DB.withSession("first-primary");
  const now = Math.floor(at / 1000);
  const due = await db
    .prepare(
      schedules +
        " AND NOT w.bootstrap AND (s.pending_slot IS NOT NULL OR (NOT s.paused AND (w.assessments_enabled OR s.scheduled_cron IS NOT NULL))) ORDER BY s.scanned,w.id LIMIT 200",
    )
    .all<Schedule>();
  // Even busy workspaces rotate out of the scan. One bounded write
  // avoids a separate round trip per workspace on every cron tick.
  if (due.results.length)
    await db
      .prepare(
        "UPDATE schedules SET scanned=? WHERE scanned<? AND workspace_id IN (SELECT value FROM json_each(?))",
      )
      .bind(now, now, JSON.stringify(due.results.map((s) => s.id)))
      .run();
  for (const s of due.results) {
    try {
      const step = scheduleStep(s, now);
      if (step.kind === "idle") continue;
      if (step.kind === "observe") {
        // Completion can win the race with dispatch saving pending_run.
        const record = await run(env, step.runId).snapshot();
        if (record && terminal(record))
          await onRunComplete(
            env,
            s.id,
            record.id,
            record.status,
            !!record.plan.result?.hasChanges,
            false,
          );
        continue;
      }
      if (step.kind === "claim") {
        if (await workspace(env, s.id).busy()) continue;
        const claim = await db
          .prepare(claimSlot)
          .bind(...step.values, s.id, s.revision, s.checked, s.run_checked ?? s.checked)
          .run();
        if (!claim.meta.changes) continue;
        s.pending_slot = step.slot;
        s.pending_kind = step.operation;
      }
      await dispatch(env, s);
    } catch {
      console.warn("Schedule unavailable", s.id);
    }
  }
  const jobs = await db
    .prepare(`
    SELECT q.*,e.destination,w.revision,json_extract(w.settings,'$.autoApplyRunTrigger') auto_apply
    FROM trigger_queue q JOIN run_triggers e ON e.id=q.edge
    JOIN workspaces w ON w.id=e.destination JOIN workspaces src ON src.id=e.source
    WHERE q.retry<=unixepoch() AND q.attempts<5 AND q.claimed_until<=unixepoch()
      AND NOT w.bootstrap AND w.delete_token IS NULL AND src.delete_token IS NULL
    ORDER BY q.retry,q.rowid LIMIT 20`)
    .all<Delivery>();
  for (const job of jobs.results) {
    const step = deliveryStep(job, id("delivery"));
    const claimed = await db
      .prepare(claimDelivery)
      .bind(...step.values)
      .run();
    if (!claimed.meta.changes) continue;
    try {
      await startSystemRun(
        env,
        job.destination,
        "trigger",
        step.key,
        step.autoApply,
        step.destinationRevision,
      );
      await db
        .prepare(acknowledgeDelivery)
        .bind(...step.owner)
        .run();
    } catch (error) {
      const failure =
        error instanceof ApiError && error.status === 422
          ? "Check remote execution and the committed configuration."
          : error instanceof ApiError && error.status === 409
            ? "Resolve the workspace conflict before retrying."
            : "Delivery could not be confirmed.";
      await db
        .prepare(delayDelivery)
        .bind(failure, ...step.owner)
        .run();
    }
  }
  const row = await db
    .prepare(
      "SELECT id FROM workspaces WHERE delete_token IS NULL ORDER BY id LIMIT 1 OFFSET (? % max(1,(SELECT count(*) FROM workspaces WHERE delete_token IS NULL)))",
    )
    .bind(Math.floor(now / 60))
    .first<string>("id");
  if (row) await sweepRuns(env, row);
}

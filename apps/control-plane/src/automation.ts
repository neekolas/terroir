import { Cron } from "croner";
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

interface Schedule {
  id: string;
  name: string;
  bootstrap: number;
  enabled: number;
  cron: string;
  paused: number;
  failures: number;
  status: string;
  last_checked_at: string | null;
  run_id: string | null;
  scheduled_cron: string | null;
  auto_apply: number;
  pending_slot: string | null;
  pending_kind: "scheduled" | "drift" | null;
  pending_run: string | null;
  checked: number;
  run_checked: number | null;
  revision: number;
}
const schedules =
  "SELECT w.id,w.name,w.bootstrap,w.assessments_enabled enabled,s.* FROM workspaces w JOIN schedules s ON s.workspace_id=w.id WHERE w.delete_token IS NULL";
function present(s: Schedule) {
  return {
    id: s.id,
    name: s.name,
    enabled: !!s.enabled,
    cron: s.cron,
    paused: !!s.paused,
    failures: s.failures,
    status: s.status,
    lastCheckedAt: s.last_checked_at,
    runId: s.run_id,
    scheduledCron: s.scheduled_cron,
    autoApply: !!s.auto_apply,
  };
}
function next(expr: unknown, after: number) {
  if (typeof expr !== "string" || expr.length > 100 || !/^[\d,*/-]+( [\d,*/-]+){4}$/.test(expr))
    fail(422, "Use a five-field UTC cron expression");
  try {
    const date = new Cron(expr, { timezone: "UTC", paused: true }).nextRun(new Date(after * 1000));
    if (date) return date.getTime() / 1000;
  } catch {
    /* report a stable validation error */
  }
  fail(422, "Invalid UTC schedule");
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
  const reset = c.req.method === "DELETE";
  const input: Row = reset
    ? { enabled: false, paused: false, cron: "0 3 * * *", scheduledCron: null, autoApply: false }
    : await c.req.json();
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail(422, "Expected schedule settings");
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
  return c.json(present(await get(c)));
}

interface Edge {
  id: string;
  source: string;
  destination: string;
  source_name: string;
  destination_name: string;
  created: string;
}
const edges =
  "SELECT e.*,s.name source_name,d.name destination_name FROM run_triggers e JOIN workspaces s ON s.id=e.source JOIN workspaces d ON d.id=e.destination";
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
      workspaces: results.filter((s) => visible.workspaceIds.has(s.id)).map(present),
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
          "INSERT OR IGNORE INTO run_triggers SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM reach WHERE node=?) AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND bootstrap=0 AND delete_token IS NULL)",
      )
      .bind(dest, key, source.id, dest, new Date().toISOString(), source.id, dest)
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
    const pages = Math.ceil(all.length / size);
    return json(rows.map(trigger), 200, {
      included: await include(c, rows),
      meta: {
        pagination: {
          "current-page": page,
          "prev-page": page > 1 ? page - 1 : null,
          "next-page": page < pages ? page + 1 : null,
          "total-pages": pages,
          "total-count": all.length,
        },
      },
    });
  });
  app.get("/api/v2/run-triggers/:edgeId", async (c) => {
    const e = await edge(c, c.req.param("edgeId"));
    return json(trigger(e), 200, { included: await include(c, [e]) });
  });
  app.delete("/api/v2/run-triggers/:edgeId", async (c) => {
    const e = await edge(c, c.req.param("edgeId"));
    await requirePermission(c, "settings", e.destination);
    await c.var.db.prepare("DELETE FROM run_triggers WHERE id=?").bind(e.id).run();
    return c.body(null, 204);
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
    .prepare(
      "UPDATE schedules SET status=CASE WHEN ? THEN ? WHEN status='drifted' THEN status ELSE 'errored' END,failures=CASE WHEN ? THEN 0 ELSE failures+1 END,paused=CASE WHEN NOT ? AND failures>=4 THEN 1 ELSE paused END,last_checked_at=?,run_id=?,pending_slot=NULL,pending_run=NULL,pending_kind=NULL WHERE workspace_id=? AND pending_slot=?",
    )
    .bind(
      +success,
      drift ? "drifted" : "healthy",
      +success,
      +success,
      new Date().toISOString(),
      runId,
      ws,
      slot,
    );
}
export async function onRunComplete(
  env: Env,
  ws: string,
  runId: string,
  status: string,
  hasChanges: boolean,
  stateChanged: boolean,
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
        "INSERT OR IGNORE INTO trigger_queue(edge,upstream) SELECT id,? FROM run_triggers WHERE source=?",
      )
      .bind(runId, ws)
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
      if (s.pending_run) {
        // Completion can win the race with dispatch saving pending_run.
        // A compact terminal record remains available after log retention.
        const record = await run(env, s.pending_run).snapshot();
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
      if (!s.pending_slot) {
        const runChecked = s.run_checked ?? s.checked;
        const drift = s.enabled ? next(s.cron, s.checked) : Infinity;
        const scheduled = s.scheduled_cron ? next(s.scheduled_cron, runChecked) : Infinity;
        const time = Math.min(drift, scheduled);
        if (time > now || (await workspace(env, s.id).busy())) continue;
        const kind = scheduled <= drift ? "scheduled" : "drift";
        // Include the kind so a late completion cannot release the other
        // claim for the same minute. Advance only to the slot we own.
        const slot = kind + ":" + time;
        const claim = await db
          .prepare(
            "UPDATE schedules SET checked=?,run_checked=?,pending_slot=?,pending_kind=? WHERE workspace_id=? AND revision=? AND checked=? AND coalesce(run_checked,checked)=? AND pending_slot IS NULL",
          )
          .bind(
            kind === "drift" ? time : s.checked,
            kind === "scheduled" ? time : runChecked,
            slot,
            kind,
            s.id,
            s.revision,
            s.checked,
            runChecked,
          )
          .run();
        if (!claim.meta.changes) continue;
        s.pending_slot = slot;
        s.pending_kind = kind;
      }
      await dispatch(env, s);
    } catch {
      console.warn("Schedule unavailable", s.id);
    }
  }
  const jobs = await db
    .prepare(
      "SELECT q.edge,q.upstream,e.destination,json_extract(w.settings,'$.autoApplyRunTrigger') auto_apply FROM trigger_queue q JOIN run_triggers e ON e.id=q.edge JOIN workspaces w ON w.id=e.destination WHERE q.retry<=unixepoch() AND q.attempts<5 AND NOT w.bootstrap ORDER BY q.retry LIMIT 20",
    )
    .all<{ edge: string; upstream: string; destination: string; auto_apply: number }>();
  for (const job of jobs.results) {
    try {
      await startSystemRun(
        env,
        job.destination,
        "trigger",
        job.edge + ":" + job.upstream,
        !!job.auto_apply,
      );
      await db
        .prepare("DELETE FROM trigger_queue WHERE edge=? AND upstream=?")
        .bind(job.edge, job.upstream)
        .run();
    } catch {
      await db
        .prepare(
          "UPDATE trigger_queue SET attempts=attempts+1,retry=unixepoch()+300 WHERE edge=? AND upstream=?",
        )
        .bind(job.edge, job.upstream)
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

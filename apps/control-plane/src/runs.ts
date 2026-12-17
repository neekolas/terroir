import { getObject, openSecret, openStreamedObject } from "./artifacts";
import { audit } from "./events";
import { can, requirePermission } from "./identity";
import { fail, json, run, workspace, type App, type Ctx, type Row } from "./platform";
import { runner } from "./runner";
import { signedUrl, verifySigned } from "./signed";
import { defaultConfiguration, prepareRun, startRun } from "./runs/admission";
import { registerConfiguration } from "./runs/configuration";
import { planDisplay } from "./runs/display";
import { checkPins } from "./runs/dispatch";
import {
  acceptsCaller,
  authorize,
  configuration,
  getRun,
  references,
  sha256,
  waiting,
  type RunRecord,
} from "./runs/model";
import { page, pagination } from "./runs/paging";
import { phaseResource, present, toRunId } from "./runs/presentation";

export { RunDO, RunWorkflow } from "./runs/actor";
export { startSystemRun, sweepRuns } from "./runs/admission";
export {
  getRunWorkspace,
  latestRunId,
  authorizeExecutor,
  livePhase,
  recordExpiry,
} from "./runs/model";
export { runResource, phaseResource } from "./runs/presentation";

async function retry(c: Ctx, r: RunRecord) {
  const recovery = r.recovery;
  if (!recovery || recovery.retryId) fail(409, "No outstanding recovery");
  const p = c.var.principal;
  await requirePermission(c, r.bootstrap ? "owner" : "admin", r.workspaceId);
  if (r.bootstrap && p.kind !== "user") fail(403, "Only an owner can retry bootstrap");
  const store = workspace(c.env, r.workspaceId);
  const current = await store.recovery();
  if (!current || current.receiptId !== recovery.receiptId) fail(409, "No outstanding recovery");
  const body = await c.req.json<Row>();
  if (
    body.acknowledge !== true ||
    typeof body.reason !== "string" ||
    !body.reason.trim() ||
    body.reason.length > 2048 ||
    body.headId !== current.headId
  )
    fail(422, "Acknowledge possible untracked resources and supply a reason and checkpoint");
  const actor = run(c.env, r.id);
  if (!recovery.stopped) {
    if (!(await runner(c.env, r.id, "apply").cancel(recovery.receiptId, true)))
      fail(409, "Executor stop not verified");
    if (!(await store.markStopped(recovery.receiptId))) fail(409, "Recovery checkpoint changed");
    await actor.markStopped(recovery.receiptId);
  }
  const retryId = "run-" + (await sha256("retry:" + recovery.receiptId));

  const variables = r.sealedVariables
    ? JSON.parse(await openSecret(c.env, r.id, r.sealedVariables))
    : [];
  const opts = r.options;
  const next = await prepareRun(
    c.env,
    r.workspaceId,
    p,
    r.config,
    {
      message: "Retry of " + r.id,
      "auto-apply": false,
      "is-destroy": opts.isDestroy,
      refresh: opts.refresh,
      "refresh-only": opts.refreshOnly,
      "minimal-refresh": opts.minimalRefresh,
      "allow-empty-apply": opts.allowEmptyApply,
      "target-addrs": opts.targetAddrs,
      "replace-addrs": opts.replaceAddrs,
      variables,
    },
    retryId,
    undefined,
    recovery.receiptId,
  );
  if (!(await actor.approveRetry(next, body.reason, current.headId)))
    fail(409, "Recovery has already been handled or the checkpoint changed.");
  return present(c, next, 201);
}

async function actionReason(c: Ctx) {
  if (!c.req.raw.body) return;
  const text = await c.req.text();
  if (!text.trim()) return;
  const body = JSON.parse(text) as {
    reason?: unknown;
    comment?: unknown;
    data?: { attributes?: { comment?: unknown } };
  };
  const reason = body?.reason ?? body?.comment ?? body?.data?.attributes?.comment;
  if (reason === undefined) return;
  if (typeof reason !== "string" || reason.length > 2048) fail(422, "Invalid action reason");
  return reason.trim() || undefined;
}

async function list(c: Ctx, workspaceIds: string[]) {
  const { offset, limit } = page(c);
  const statuses = c.req.query("filter[status]")?.split(",");
  const operations = c.req.query("filter[operation]")?.split(",");
  const search = c.req.query("search[basic]")?.toLowerCase();
  const source = c.req.query("filter[source]")?.split(",");
  const commit = c.req.query("search[commit]");
  const user = c.req.query("search[user]");
  const filtered = statuses || operations || search || source || commit || user;
  let total = 0;
  const rows: RunRecord[] = [];
  for (const ws of workspaceIds) {
    if (!(await can(c.env, c.var.principal, "runs:read", ws))) continue;
    const simple = workspaceIds.length === 1 && !filtered;
    let cursor = simple ? offset : 0;
    for (;;) {
      const refs = await references(c.env, ws, "runs", cursor, simple ? limit : 50);
      const records = await Promise.all(refs.ids.map((ref) => getRun(c.env, ref)));
      if (!filtered && cursor === (simple ? offset : 0)) total += refs.total;
      for (const r of records) {
        if (statuses && !statuses.includes(r.status)) continue;
        if (source && !source.includes("tfe-api")) continue;
        if (user && user !== r.creator.name) continue;
        if (
          commit &&
          commit !==
            (r.creator as { admission?: { claims?: { sha?: string } } }).admission?.claims?.sha
        )
          continue;
        if (search && !r.message.toLowerCase().includes(search) && !r.id.includes(search)) continue;
        const operation = r.savePlan
          ? "save_plan"
          : r.options.isDestroy
            ? "destroy"
            : r.options.refreshOnly
              ? "refresh_only"
              : r.planOnly
                ? "plan_only"
                : "plan_and_apply";
        if (operations && !operations.includes(operation)) continue;
        if (filtered) total++;
        rows.push(r);
      }
      cursor += refs.ids.length;
      if (
        simple ||
        !refs.ids.length ||
        cursor >= refs.total ||
        (!filtered && cursor >= offset + limit)
      )
        break;
    }
  }
  const ordered = rows.sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  return present(
    c,
    workspaceIds.length === 1 && !filtered ? ordered : ordered.slice(offset, offset + limit),
    200,
    pagination(offset, limit, total),
  );
}

export function registerRuns(app: App) {
  registerConfiguration(app);
  app.post("/api/v2/runs", async (c) => {
    const { data } = await c.req.json<{
      data?: { attributes?: Row; relationships?: Record<string, { data?: { id?: string } }> };
    }>();
    const rels = data?.relationships;
    const ws = rels?.workspace?.data?.id;
    // go-tfe sends {data: null} when no configuration is selected.
    const relation = rels?.["configuration-version"];
    const cv = relation?.data?.id;
    if (
      typeof ws !== "string" ||
      (relation !== undefined && relation?.data !== null && typeof cv !== "string")
    )
      fail(422, "Workspace and configuration IDs required");
    await requirePermission(c, "runs:read", ws);
    // The browser promises the last committed configuration. The public TFC
    // endpoint defaults to the latest non-speculative, non-provisional upload.
    const browser = new URL(c.req.url).pathname.startsWith("/api/internal/");
    const config =
      cv !== undefined
        ? await configuration(c.env, cv)
        : await defaultConfiguration(
            c.env,
            ws,
            browser,
            data?.attributes?.["is-destroy"] === true ? c.var.principal : undefined,
          );
    const key = c.req.header("Idempotency-Key");
    const runId = key
      ? "run-" + (await sha256(JSON.stringify([c.var.principal.id, ws, key])))
      : undefined;
    return present(
      c,
      await startRun(c.env, ws, c.var.principal, config, data?.attributes ?? {}, runId),
      201,
    );
  });
  app.get("/api/v2/workspaces/:ws/runs", async (c) => {
    await requirePermission(c, "runs:read", c.req.param("ws"));
    return list(c, [c.req.param("ws")]);
  });
  app.get("/api/v2/organizations/:org/runs", async (c) => {
    if (c.req.param("org") !== c.env.ORG_NAME) fail(404, "Organization not found");
    const result = await c.var.db
      .prepare("SELECT id FROM workspaces ORDER BY id")
      .all<{ id: string }>();
    return list(
      c,
      result.results.map((r) => r.id),
    );
  });
  app.get("/api/v2/runs/:id", async (c) => present(c, await getRun(c.env, c.req.param("id"))));
  for (const path of ["run-events", "task-stages", "policy-checks"]) {
    app.get("/api/v2/runs/:id/" + path, async (c) => {
      const r = await getRun(c.env, c.req.param("id")!);
      await requirePermission(c, "runs:read", r.workspaceId);
      return json([], 200, pagination(0, 20, 0));
    });
  }
  app.post("/api/v2/runs/:id/actions/:action", async (c) => {
    const r = await getRun(c.env, c.req.param("id"));
    const actor = run(c.env, r.id);
    const p = c.var.principal;
    const action = c.req.param("action");
    await requirePermission(c, "runs:read", r.workspaceId);
    if (!acceptsCaller(r, p)) fail(403, "This workflow did not create the run");
    if (action === "retry") return retry(c, r);
    const reason = await actionReason(c);
    let ok;
    if (action === "apply" || action === "discard") {
      await requirePermission(c, r.bootstrap ? "owner" : "apply", r.workspaceId);
      if (r.bootstrap && p.kind !== "user") fail(403, "Owner approval required");
      if (action === "apply") {
        if (c.env.REQUIRE_APPROVAL_COMMENT === "true" && !reason)
          fail(422, "An approval comment is required.");
        if (!waiting(r) || !(await checkPins(c.env, { ...r, confirmedBy: p }, "apply")))
          fail(409, "Plan is stale or unavailable. Queue a fresh plan.");
        ok = await actor.confirm(p, reason);
      } else ok = await actor.cancel("discarded", p, reason);
    } else if (action === "cancel") {
      await requirePermission(c, r.planOnly ? "plan" : "queue", r.workspaceId);
      ok = await actor.cancel("canceled", p, reason);
    } else if (action === "force-cancel") {
      await requirePermission(c, "admin", r.workspaceId);
      ok = await actor.cancel("force_canceled", p, reason);
    } else fail(404, "Unknown run action");
    if (!ok) fail(409, "Run no longer accepts this action");
    return new Response(null, { status: 202 });
  });
  for (const phase of ["plan", "apply"] as const) {
    app.get("/api/v2/" + (phase === "plan" ? "plans" : "applies") + "/:id", async (c) =>
      json(await phaseResource(c.env, toRunId(phase, c.req.param("id")!), c.var.principal, phase)),
    );
  }
  app.get("/signed/:sig/logs/:id/:phase", async (c) => {
    const p = await verifySigned(c);
    const phase = c.req.param("phase");
    if (phase !== "plan" && phase !== "apply") fail(404, "Unknown phase");
    if (p.kind === "ci") fail(403, "Raw logs unavailable");
    const r = await getRun(c.env, c.req.param("id"));
    await authorize(c.env, p, "runs:read", r.workspaceId);
    if (r.expired) fail(410, "Logs expired");
    const offset = Number(c.req.query("offset") ?? 0),
      limit = Number(c.req.query("limit") ?? 65536);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1024 * 1024
    )
      fail(400, "Invalid log range");
    const bytes = await run(c.env, r.id).readLog(phase, offset, limit);
    // An archive read may span several storage requests. Honor changes to
    // membership, the token and the workspace grant before releasing a batch.
    if (bytes.length) await authorize(c.env, await verifySigned(c), "runs:read", r.workspaceId);
    return new Response(new Uint8Array(bytes), {
      headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
    });
  });
  for (const representation of ["json-output", "json-output-redacted"] as const) {
    app.get(`/api/v2/plans/:id/${representation}`, async (c) => {
      const r = await getRun(c.env, toRunId("plan", c.req.param("id")));
      await requirePermission(c, "state:read", r.workspaceId);
      if (!r.plan.result?.savedPlan?.planJsonKey || r.expired) fail(404, "Plan unavailable");
      c.header("cache-control", "no-store");
      return c.redirect(
        await signedUrl(
          c.env,
          "GET",
          "/plans/" + c.req.param("id") + "/" + representation,
          c.var.principal,
        ),
        307,
      );
    });
    app.get(`/signed/:sig/plans/:id/${representation}`, async (c) => {
      const p = await verifySigned(c);
      const r = await getRun(c.env, toRunId("plan", c.req.param("id")));
      await authorize(c.env, p, "state:read", r.workspaceId);
      const result = r.plan.result;
      const key = result?.savedPlan?.planJsonKey;
      if (!result || !key || r.expired) fail(404, "Plan unavailable");
      await audit(c.env, p, "plan.download", r.id, { workspaceId: r.workspaceId });
      let body: Uint8Array<ArrayBuffer> | string;
      if (representation === "json-output-redacted") {
        const object = await openStreamedObject(c.env, c.env.ARTIFACTS_BUCKET, key);
        if (!object) fail(404, "Plan unavailable");
        body = await planDisplay(object.body, result.hasChanges);
      } else {
        body =
          (await getObject(c.env, c.env.ARTIFACTS_BUCKET, key)) ?? fail(404, "Plan unavailable");
      }
      // Recheck the grant and retention after storage and rendering work.
      if ((await getRun(c.env, r.id)).expired) fail(404, "Plan unavailable");
      await authorize(c.env, await verifySigned(c), "state:read", r.workspaceId);
      return new Response(body, {
        headers: { "cache-control": "no-store", "content-type": "application/json" },
      });
    });
  }
}

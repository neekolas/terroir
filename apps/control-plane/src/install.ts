import { publicKeyForSeed, sha256Hex } from "@terroir-infra/crypto";
import { bootstrapWorkspaceId, terminal } from "@terroir-infra/domain";
import { bootstrapName, settings, workspaceSettings } from "./directory/input";
import { audit } from "./events";
import { requirePermission } from "./identity";
import { fail, id, run, workspace, type App, type Ctx, type Row } from "./platform";
import { startRun } from "./runs/admission";
import { configuration } from "./runs/model";
import { installation, replaceInstall, type Install } from "./state/install";

async function prepare(c: Ctx, installationId: string, fingerprint: string): Promise<Install> {
  const row: Install = {
    installationId,
    fingerprint,
    ownerId: c.var.principal.id,
    projectId: id("prj"),
    workspaceId: bootstrapWorkspaceId(installationId),
    runId: null,
    verifyRunId: null,
    headId: null,
    configurationId: null,
    configDigest: null,
    verified: false,
  };
  const db = c.var.db;
  // Atomic directory reservation. Directory reads publish the initial
  // settings revisions to their actors, even if this response gets lost.
  const project = settings(c, { description: "Platform governance" }, {});
  const ws = workspaceSettings(c, { "allow-destroy-plan": false }, {}, true);
  try {
    await db.batch([
      db.prepare("UPDATE organization_settings SET managed=1"),
      db
        .prepare("INSERT INTO projects(id,name,settings) VALUES(?,?,?)")
        .bind(row.projectId, bootstrapName, JSON.stringify(project)),
      db
        .prepare("INSERT INTO workspaces(id,name,project_id,settings) VALUES(?,?,?,?)")
        .bind(row.workspaceId, bootstrapName, row.projectId, JSON.stringify(ws)),
      db
        .prepare("INSERT INTO remote_install(singleton,record) VALUES(1,?)")
        .bind(JSON.stringify(row)),
    ]);
  } catch {
    fail(409, "Could not reserve the bootstrap workspace. Check for an existing installation.");
  }
  return row;
}

async function settled(c: Ctx, row: Install) {
  const store = workspace(c.env, row.workspaceId);
  const state = await store.stateInfo();
  if (state.locked || state.markerPending || (await store.busy()))
    fail(409, "Wait for state publication, unlock and recovery before continuing.");
  return state.head;
}

async function proveApply(c: Ctx, row: Install) {
  if (!row.runId) fail(409, "Queue the initial plan first.");
  const r = await run(c.env, row.runId).snapshot();
  const head = await settled(c, row);
  if (
    !r ||
    r.status !== "applied" ||
    r.installation !== "run" ||
    r.manageTokens ||
    r.config.id !== row.configurationId ||
    r.config.digest !== row.configDigest ||
    r.workspaceId !== row.workspaceId ||
    r.creator.id !== row.ownerId ||
    r.confirmedBy?.id !== row.ownerId ||
    r.confirmedBy.kind !== "user" ||
    !r.confirmedBy.owner ||
    !head ||
    (head.id !== r.pins?.head?.id && head.receiptId !== r.apply.id)
  )
    fail(409, "Wait for the approved initial apply and its committed state.");
  return head;
}

async function complete(c: Ctx, row: Install) {
  if (!row.verifyRunId) fail(409, "Verify the initial apply first.");
  const head = await proveApply(c, row);
  const check = await run(c.env, row.verifyRunId).snapshot();
  if (
    check?.status !== "planned_and_finished" ||
    check.plan.result?.hasChanges !== false ||
    check.workspaceId !== row.workspaceId ||
    check.pins?.head?.id !== head.id ||
    check.config.id !== row.configurationId ||
    check.config.digest !== row.configDigest ||
    check.installation !== "verify" ||
    check.creator.id !== row.ownerId
  )
    fail(409, "Wait for a successful verification plan with no changes.");
  const next = { ...row, verified: true };
  await replaceInstall(c.env, row, next);
  return next;
}

// Claim an exact run and archive before crossing the actor boundary. Resume
// repeats RunDO.start with that ID even after a lost dispatch response.
async function queue(c: Ctx, row: Install, body: Row) {
  const verification = body.action === "verify";
  const retry = body.action === "retry";
  const cvId = body.configurationId ?? row.configurationId;
  const digest = body.configDigest ?? row.configDigest;
  if (typeof cvId !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
    fail(422, "Supply the uploaded configuration ID and SHA-256.");
  const existing = verification ? row.verifyRunId : row.runId;
  if (existing && !retry) {
    if (row.configurationId !== cvId || row.configDigest !== digest)
      fail(409, "The installation is pinned to a different configuration.");
    if (await run(c.env, existing).snapshot()) return row;
  }
  const config = await configuration(c.env, cvId);
  if (
    config.workspaceId !== row.workspaceId ||
    config.creator !== row.ownerId ||
    config.speculative ||
    config.provisional ||
    config.autoQueue ||
    config.upgradeId ||
    config.digest !== digest
  )
    fail(409, "Upload an ordinary, unqueued configuration as the owner.");
  if (retry || !existing) {
    const priorId = row.verifyRunId ?? row.runId;
    if (retry) {
      if (
        !priorId ||
        priorId !== body.expectedRunId ||
        typeof body.reason !== "string" ||
        !body.reason.trim() ||
        body.reason.length > 2048
      )
        fail(422, "Supply the failed run ID and reason for retry.");
      const prior = await run(c.env, priorId).snapshot();
      if (!prior || !terminal(prior) || ["applied", "planned_and_finished"].includes(prior.status))
        fail(409, "Inspect the existing run before retrying.");
    }
    const head = verification ? await proveApply(c, row) : await settled(c, row);
    if (!verification && !retry && head) fail(409, "Initial state already exists.");
    if (verification && (cvId !== row.configurationId || digest !== row.configDigest))
      fail(409, "Verify the same configuration as the approved apply.");
    const runId = id("run");
    const next = verification
      ? { ...row, verifyRunId: runId, headId: head!.id }
      : {
          ...row,
          configurationId: cvId,
          configDigest: digest,
          runId,
          verifyRunId: null,
          headId: head?.id ?? null,
        };
    if (retry)
      await audit(c.env, c.var.principal, "installation.retry-requested", row.workspaceId, {
        runId: priorId,
        retryId: runId,
        reason: body.reason,
        headId: next.headId,
      });
    await replaceInstall(c.env, row, next);
    row = next;
  }
  const selected = verification ? row.verifyRunId : row.runId;
  if (!selected) fail(409, "No pinned run for this installation.");
  await startRun(
    c.env,
    row.workspaceId,
    c.var.principal,
    config,
    {
      message: verification ? "Verify the organization configuration" : "Set up the organization",
      "allow-empty-apply": !verification,
    },
    selected,
    undefined,
    undefined,
    verification ? "verify" : "run",
  );
  return row;
}

async function handle(c: Ctx) {
  const env = c.env;
  if (!env.TERROIR_INSTALL_ID || env.BOOTSTRAP_TOKEN_HASH)
    fail(404, "Remote installation unavailable.");
  if (c.var.principal.kind !== "user" || !c.var.principal.owner)
    fail(403, "Sign in as the organization owner.");
  await requirePermission(c, "owner");
  const binding = env.PQ_KEK_PRIV_V1;
  const fingerprint = sha256Hex(
    publicKeyForSeed(typeof binding === "string" ? binding : await binding.get()),
  );
  if (fingerprint !== env.TERROIR_KEY_FINGERPRINT)
    fail(409, "The bound recovery key does not match the installation fingerprint.");
  let row = await installation(env);
  if (row && row.ownerId !== c.var.principal.id) fail(409, "The installation owner changed.");
  if (c.req.method === "POST") {
    const body = await c.req.json<Row>();
    if (body?.installationId !== env.TERROIR_INSTALL_ID) fail(409, "Installation ID mismatch.");
    if (body.action === "prepare") row ??= await prepare(c, env.TERROIR_INSTALL_ID, fingerprint);
    else if (!row) fail(409, "Prepare the installation first.");
    else if (body.action === "complete") {
      if (!row.verified) row = await complete(c, row);
    } else if (body.action === "run" || body.action === "verify" || body.action === "retry") {
      if (row.verified) fail(409, "Installation is already complete.");
      row = await queue(c, row, body);
    } else fail(422, "Unknown installation action.");
  }
  return c.json({
    installationId: env.TERROIR_INSTALL_ID,
    fingerprint,
    projectId: row?.projectId ?? null,
    workspaceId: row?.workspaceId ?? null,
    configurationId: row?.configurationId ?? null,
    configDigest: row?.configDigest ?? null,
    runId: row?.runId ?? null,
    verifyRunId: row?.verifyRunId ?? null,
    verified: row?.verified ?? false,
  });
}

export function registerInstall(app: App) {
  app.get("/api/v1/admin/install", handle);
  app.post("/api/v1/admin/install", handle);
}

import { terminal } from "@terroir-infra/domain";
import { parseManifest } from "../../oidc-gateway/src/manifest";
import { audit } from "./events";
import { bootstrapStatus, requirePermission } from "./identity";
import { fail, id, run, workspace, type App, type Ctx, type Env, type Row } from "./platform";
import { activeUpgrade, gate, replaceUpgrade, type Gate, type Upgrade } from "./state/gate";
import { currentOutputs } from "./state/resources";
import { digest, parse } from "./state/snapshot";
import { readBounded } from "./state/uploads";

const primary = (env: Env) => env.DB.withSession("first-primary");
const validDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

async function begin(c: Ctx, row: Gate, body: Row) {
  const { release, releaseDigest, workspaceId } = body;
  if ((await bootstrapStatus(c.env)) !== "cutover")
    fail(409, "Revoke setup access and finish state migration before upgrading");
  if (row.enabled) fail(409, "Maintenance is already in progress");
  if (
    typeof release !== "string" ||
    !/^0\.0\.[1-9]\d{0,14}$/.test(release) ||
    Number(release.slice(4)) < Number(c.env.TERROIR_VERSION.slice(4)) ||
    typeof workspaceId !== "string" ||
    !validDigest(releaseDigest)
  )
    fail(422, "Supply a supported release, its SHA-256 and the bootstrap workspace");
  const upgrade: Upgrade = {
    id: id("upgrade"),
    phase: "draining",
    revision: row.revision + 1,
    ownerId: c.var.principal.id,
    workspaceId,
    release,
    releaseDigest,
    configDigest: null,
    gatewayDigest: null,
    configurationId: null,
    runId: null,
  };
  const result = await primary(c.env)
    .prepare(`UPDATE deployment_gate SET enabled=1, revision=revision+1,
    through_id='', checked=0, active_upgrade=?
    WHERE singleton=1 AND enabled=0 AND revision=? AND active_upgrade IS NULL
    AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND bootstrap=1 AND delete_token IS NULL)`)
    .bind(JSON.stringify(upgrade), row.revision, workspaceId)
    .run();
  if (!result.meta.changes) fail(409, "Check the maintenance revision and bootstrap workspace");
  return upgrade;
}

async function reopen(env: Env, upgrade: Upgrade) {
  const result = await primary(env)
    .prepare(`UPDATE deployment_gate SET enabled=0, revision=revision+1,
    through_id='', checked=0, active_upgrade=NULL, completed_upgrade=COALESCE(?, completed_upgrade)
    WHERE singleton=1 AND enabled=1 AND revision=? AND active_upgrade=?`)
    .bind(
      upgrade.phase === "verifying" ? JSON.stringify({ ...upgrade, phase: "complete" }) : null,
      upgrade.revision,
      JSON.stringify(upgrade),
    )
    .run();
  if (!result.meta.changes) fail(409, "Upgrade changed. Read the current upgrade before resuming.");
}

async function settled(env: Env, upgrade: Upgrade) {
  const store = workspace(env, upgrade.workspaceId);
  const info = await store.stateInfo();
  if (!info.head || info.locked || info.markerPending || (await store.busy()))
    fail(409, "Wait for a finalized, unlocked bootstrap state and resolve any recovery first");
  return info.head;
}

// Bind the gateway check to the actual configuration and committed state.
// A normal no-op apply may leave the existing state version untouched.
async function approvedGateway(c: Ctx, upgrade: Upgrade) {
  const r = upgrade.runId && (await run(c.env, upgrade.runId).snapshot());
  if (
    !r ||
    r.status !== "applied" ||
    !r.bootstrap ||
    r.workspaceId !== upgrade.workspaceId ||
    r.config.id !== upgrade.configurationId ||
    r.config.digest !== upgrade.configDigest ||
    r.creator.id !== upgrade.ownerId ||
    r.confirmedBy?.kind !== "user" ||
    !r.confirmedBy.owner ||
    r.confirmedBy.id !== upgrade.ownerId
  )
    fail(409, "Wait for the approved bootstrap apply to succeed");
  const head = await settled(c.env, upgrade);
  if (head.id !== r.pins?.head?.id && head.receiptId !== r.apply.id)
    fail(409, "Bootstrap state changed outside the upgrade");
  const rows = await currentOutputs(c.env, upgrade.workspaceId, c.var.principal);
  const output = (name: string) =>
    rows.find((row) => row.attributes.name === name)?.attributes.value;
  if (output("terroir_version") !== upgrade.release)
    fail(409, "Bootstrap release output does not match");
  let manifest;
  try {
    manifest = parseManifest(output("gateway_manifest"));
  } catch {
    fail(409, "The bootstrap gateway manifest is invalid");
  }
  if (manifest.grants.some((g) => g.workspaceId === upgrade.workspaceId))
    fail(409, "Bootstrap cannot depend on its own gateway");
  return digest(new TextEncoder().encode(JSON.stringify(manifest)));
}

async function checkGateway(env: Env, upgrade: Upgrade, expected: unknown) {
  if (!validDigest(expected) || expected !== upgrade.gatewayDigest)
    fail(409, "Check the committed gateway digest");
  const deployed = await env.OIDC_GATEWAY?.describe();
  if (!deployed || deployed.digest !== expected || deployed.version !== upgrade.release)
    fail(409, "Verify the deployed gateway release and digest");
  const old = await primary(env)
    .prepare(`SELECT 1 FROM gateway_grants WHERE digest IS NULL OR digest<>? LIMIT 1`)
    .bind(expected)
    .first();
  if (old) fail(409, "Revoke stale grants and complete any pending gateway checks");
}

type Drained = (env: Env, row: Gate) => Promise<{ ready: boolean }>;
async function transition(c: Ctx, row: Gate, body: Row, status: Drained) {
  if (body.action === "begin") return begin(c, row, body);
  const active = activeUpgrade(c.env, row);
  if (
    !active ||
    active.ownerId !== c.var.principal.id ||
    active.id !== body.id ||
    active.revision !== body.revision
  )
    fail(409, "Check the active upgrade, revision and owner");
  let next: Upgrade;
  switch (body.action) {
    case "cancel":
      if (active.phase !== "draining") fail(409, "The core deployment may already have started");
      await reopen(c.env, active);
      return active;
    case "drained":
      if (active.phase !== "draining" || !(await status(c.env, row)).ready)
        fail(409, "Wait for the maintenance scan to finish");
      await settled(c.env, active);
      next = { ...active, phase: "core" };
      break;
    case "configure":
    case "retry": {
      const retry = body.action === "retry";
      if (
        active.phase !== (retry ? "configuring" : "core") ||
        c.env.TERROIR_VERSION !== active.release
      )
        fail(409, "Verify the core release and upgrade phase");
      if (!validDigest(body.configDigest)) fail(422, "Configuration SHA-256 required");
      if (retry && active.runId) {
        const r = await run(c.env, active.runId).snapshot();
        if (!r || !terminal(r) || r.status === "applied")
          fail(409, "Only a stopped, unsuccessful run may be retried");
      }
      await settled(c.env, active);
      next = {
        ...active,
        phase: "configuring",
        configDigest: body.configDigest,
        id: retry ? id("upgrade") : active.id,
        configurationId: null,
        runId: null,
      };
      break;
    }
    case "verify":
      if (active.phase !== "configuring") fail(409, "Expected a bootstrap run");
      next = { ...active, phase: "verifying", gatewayDigest: await approvedGateway(c, active) };
      break;
    case "finish":
      if (active.phase !== "verifying") fail(409, "Verification is required");
      await settled(c.env, active);
      await checkGateway(c.env, active, body.gatewayDigest);
      await reopen(c.env, active);
      return active;
    default:
      fail(422, "Unknown upgrade action");
  }
  await replaceUpgrade(c.env, active, next);
  return next;
}

export function registerUpgrade(app: App, status: Drained) {
  app.on(["GET", "POST"], "/api/v1/admin/upgrade", async (c) => {
    const actor = c.var.principal;
    if (actor.kind !== "user" || !actor.owner) fail(403, "Organization owner required");
    await requirePermission(c, "owner");
    if (c.req.method === "POST") {
      const body = parse(await readBounded(c.req.raw, 2048));
      const updated = await transition(c, await gate(c.env), body, status);
      await audit(c.env, actor, "upgrade." + body.action, updated.id, {
        workspaceId: updated.workspaceId,
        runId: updated.runId,
        phase: updated.phase,
        sha256: updated.releaseDigest,
      });
    }
    const row = await gate(c.env);
    const upgrade = activeUpgrade(c.env, row);
    if (upgrade && upgrade.ownerId !== actor.id) fail(403, "Original upgrade owner required");
    return c.json({
      running: c.env.TERROIR_VERSION,
      upgrade,
      completed: row.completed_upgrade ? JSON.parse(row.completed_upgrade) : null,
    });
  });
}

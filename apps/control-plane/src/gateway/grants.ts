import type { Grant, Phase } from "../../../oidc-gateway/src/manifest";
import type { Issuance } from "../../../oidc-gateway/src/protocol";
import { fail, type Env } from "../platform";
import { authorizeExecutor } from "../runs";

export function primary(env: Env) {
  return env.DB.withSession("first-primary");
}

// An absent row is disabled. A null digest reserves one verification
// attempt and never permits issuance. Only a successful probe can promote it.
export interface GrantRow {
  phase: Phase;
  workspaceId: string;
  digest: string | null;
  projectId: string;
}
export function grantState(row: GrantRow | undefined, target: Grant | undefined, digest: string) {
  if (!row) return "disabled";
  if (!row.digest) return "verifying";
  return target && target.projectId === row.projectId && row.digest === digest
    ? "enabled"
    : "stale";
}

interface Activation {
  digest: string;
  epoch: string;
  projectId: string;
}

// Bootstrap installs the gateway. It must never rely on that Worker, even
// when a stale activation exists while the core runs a newer release.
function activation(env: Env, workspaceId: string, phase: Phase) {
  return primary(env)
    .prepare(
      `SELECT g.digest, g.epoch, w.project_id AS projectId
     FROM gateway_grants g JOIN workspaces w ON w.id=g.workspace_id
     WHERE w.bootstrap=0 AND w.delete_token IS NULL AND g.workspace_id=? AND g.phase=? AND g.digest IS NOT NULL`,
    )
    .bind(workspaceId, phase)
    .first<Activation>();
}

export async function gatewayRevision(env: Env, workspaceId: string) {
  const rows = await primary(env)
    .prepare(
      `SELECT g.epoch FROM gateway_grants g JOIN workspaces w ON w.id=g.workspace_id
       WHERE w.bootstrap=0 AND g.workspace_id=? AND g.digest IS NOT NULL ORDER BY g.phase`,
    )
    .bind(workspaceId)
    .all<{ epoch: string }>();
  return rows.results.map((row) => row.epoch).join(":");
}

function inOrganization(env: Env, grant: Grant) {
  return grant.audience.split(":")[1] === env.ORG_NAME;
}

export async function enabledProviders(env: Env, workspaceId: string, phase: Phase) {
  const row = await activation(env, workspaceId, phase);
  if (!row) return { aws: false, epoch: "" };
  const info = await env.OIDC_GATEWAY?.describe();
  const target = info?.grants.find((g) => g.workspaceId === workspaceId && g.phase === phase);
  if (
    !target ||
    info?.digest !== row.digest ||
    target.projectId !== row.projectId ||
    !inOrganization(env, target)
  ) {
    fail(409, "Cloud identity changed. Verify the deployed grant before starting a run.");
  }
  return {
    aws: !!target.aws,
    gcp: target.gcp ? { serviceAccount: target.gcp.serviceAccount } : undefined,
    epoch: row.epoch,
  };
}

export async function authorized(env: Env, input: Issuance, digest: string, projectId: string) {
  const active = await authorizeExecutor(env, input.token);
  if (
    !active ||
    active.workspaceId !== input.workspaceId ||
    active.phase !== input.phase ||
    active.runId !== input.runId ||
    active.receiptId !== input.receiptId ||
    !active.gatewayRevision.split(":").includes(input.epoch)
  )
    return false;
  const row = await activation(env, input.workspaceId, input.phase);
  return !!row && row.epoch === input.epoch && row.digest === digest && row.projectId === projectId;
}

export async function enable(env: Env, workspaceId: string, phase: Phase, digest: string) {
  const gateway = env.OIDC_GATEWAY;
  if (!gateway) fail(503, "Cloud identity is unavailable");
  const info = await gateway.describe();
  const grant = info.grants.find((g) => g.workspaceId === workspaceId && g.phase === phase);
  if (!grant || digest !== info.digest || !inOrganization(env, grant))
    fail(409, "Check the deployed manifest");
  // Reserve an epoch. A concurrent revocation deletes the reservation, so
  // even a successful exchange cannot restore a revoked grant.
  const db = primary(env);
  const epoch = crypto.randomUUID();
  const reserved = await db
    .prepare(
      `INSERT INTO gateway_grants(workspace_id,phase,epoch)
       SELECT id,?,? FROM workspaces WHERE bootstrap=0 AND delete_token IS NULL AND id=? AND project_id=?
     ON CONFLICT(workspace_id,phase) DO UPDATE SET epoch=excluded.epoch WHERE digest IS NULL`,
    )
    .bind(phase, epoch, workspaceId, grant.projectId)
    .run();
  if (!reserved.meta.changes) fail(409, "Verify the workspace and revoke any prior grant first");
  if (!(await gateway.probe(workspaceId, phase, digest).catch(() => false))) {
    await db
      .prepare(
        "DELETE FROM gateway_grants WHERE workspace_id=? AND phase=? AND epoch=? AND digest IS NULL",
      )
      .bind(workspaceId, phase, epoch)
      .run();
    fail(502, "Cloud identity verification failed");
  }
  const enabled = await primary(env)
    .prepare(
      `UPDATE gateway_grants SET digest=? WHERE workspace_id=? AND phase=? AND epoch=?
      AND EXISTS(SELECT 1 FROM workspaces WHERE bootstrap=0 AND delete_token IS NULL AND id=? AND project_id=?)`,
    )
    .bind(digest, workspaceId, phase, epoch, workspaceId, grant.projectId)
    .run();
  if (!enabled.meta.changes) fail(409, "Grant changed during verification");
}

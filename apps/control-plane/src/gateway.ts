import { WorkerEntrypoint } from "cloudflare:workers";
import type { Authority, Issuance } from "../../oidc-gateway/src/protocol";
import type { Phase } from "../../oidc-gateway/src/manifest";
import { fail, json, type App, type Ctx, type Env } from "./platform";
import { audit } from "./events";
import { requirePermission } from "./identity";
import { authorizeExecutor, recordExpiry } from "./runs";
import { authorized, enable, primary, grantState, type GrantRow } from "./gateway/grants";
export { enabledProviders, gatewayRevision } from "./gateway/grants";
export type { GatewayService } from "../../oidc-gateway/src/protocol";

export class GatewayAuthority extends WorkerEntrypoint<Env> implements Authority {
  async authorize(input: Issuance, digest: string, projectId: string, expiresAt?: number) {
    if (!(await authorized(this.env, input, digest, projectId))) return false;
    if (expiresAt === undefined) return true;
    // Never release a session until its expiry is durable. Check again after
    // the writes, since a cancellation or revocation can race the exchange.
    const { runId, receiptId, workspaceId, phase, provider } = input;
    await recordExpiry(this.env, runId, receiptId, expiresAt);
    await audit(
      this.env,
      { id: runId, kind: "executor", name: runId, owner: false, workspaceId },
      "cloud.credentials",
      workspaceId,
      {
        runId,
        phase,
        provider,
        receiptId,
        expiresAt,
      },
    );
    return authorized(this.env, input, digest, projectId);
  }
}

async function credentials(c: Ctx) {
  if (new URL(c.req.url).search) fail(400, "Unexpected credential parameters");
  const provider = c.req.param("provider");
  if (provider !== "aws" && provider !== "gcp") fail(404, "Unknown cloud provider");
  const token = /^Bearer ([^\s,]+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const epoch = c.req.header("x-terroir-grant");
  if (!token || !epoch) fail(401, "Missing phase credential");
  const body = c.req.raw.body?.getReader();
  if (body && !(await body.read()).done) {
    await body.cancel();
    fail(400, "Unexpected credential parameters");
  }
  const active = await authorizeExecutor(c.env, token);
  if (!active || active.runId !== c.req.header("x-terroir-run")) fail(403, "Invalid run");
  const { workspaceId, runId, phase, receiptId } = active;
  const input = { workspaceId, runId, phase, receiptId, token, provider, epoch } satisfies Issuance;
  const gateway = c.env.OIDC_GATEWAY;
  if (!gateway) fail(503, "Cloud identity is unavailable");
  const result = await gateway.mintRunCredentials(input).catch(() => {
    fail(502, "Cloud credential exchange failed");
  });
  if (!result || result.provider !== provider) fail(403, "No active cloud grant");
  const ttl = Math.floor((result.expiresAt - Date.now()) / 1000);
  if (ttl <= 0) fail(502, "Cloud credentials expired");
  return Response.json(
    result.provider === "gcp" ? { ...result.value, expires_in: ttl } : result.value,
    { headers: { "cache-control": "no-store" } },
  );
}

async function owner(c: Ctx) {
  if (c.var.principal.kind !== "user") fail(403, "An organization owner is required");
  await requirePermission(c, "owner");
}

function phaseOf(c: Ctx): Phase {
  const phase = c.req.param("phase");
  if (phase !== "plan" && phase !== "apply") fail(404, "Unknown phase");
  return phase;
}

async function settings(c: Ctx) {
  const workspaceId = c.req.param("workspaceId");
  if (c.var.principal.kind !== "user") fail(403, "A user account is required");
  if (workspaceId) await requirePermission(c, "admin", workspaceId);
  else await owner(c);
  const info = await c.env.OIDC_GATEWAY?.describe();
  if (!info) return json({ issuer: null, digest: null, grants: [] });
  const active = await primary(c.env)
    .prepare(
      `SELECT g.workspace_id AS workspaceId,g.phase,g.digest,w.project_id AS projectId
      FROM gateway_grants g JOIN workspaces w ON g.workspace_id=w.id
      WHERE w.delete_token IS NULL AND (? IS NULL OR g.workspace_id=?)`,
    )
    .bind(workspaceId ?? null, workspaceId ?? null)
    .all<GrantRow>();
  const rows = new Map(active.results.map((g) => [g.workspaceId + ":" + g.phase, g]));
  const grants = info.grants
    .filter((g) => !workspaceId || g.workspaceId === workspaceId)
    .map((g) => {
      const key = g.workspaceId + ":" + g.phase;
      const state = grantState(rows.get(key), g, info.digest);
      rows.delete(key);
      return { ...g, state, enabled: state === "enabled", needsRevocation: state === "stale" };
    });
  // A removed manifest entry cannot mint credentials. Keep its old
  // activation visible so an owner can revoke it without redeploying it.
  for (const row of rows.values()) {
    grants.push({
      ...row,
      audience: "Removed from deployment",
      aws: null,
      gcp: null,
      state: grantState(row, undefined, info.digest),
      enabled: false,
      needsRevocation: true,
    });
  }
  return json({ ...info, grants });
}

export function registerGateway(app: App) {
  app.post("/internal/tf-credentials/v1/:provider", credentials);
  for (const base of ["/api/v1/admin/gateway", "/api/internal/gateway"]) {
    app.get(base, settings);
    app.get(base + "/:workspaceId", settings);
    app.post(base + "/:workspaceId/:phase/:digest", async (c) => {
      await owner(c);
      await enable(c.env, c.req.param("workspaceId")!, phaseOf(c), c.req.param("digest")!);
      return json({ enabled: true });
    });
    app.delete(base + "/:workspaceId/:phase", async (c) => {
      await owner(c);
      await primary(c.env)
        .prepare("DELETE FROM gateway_grants WHERE workspace_id=? AND phase=?")
        .bind(c.req.param("workspaceId"), phaseOf(c))
        .run();
      return json({ enabled: false });
    });
  }
}

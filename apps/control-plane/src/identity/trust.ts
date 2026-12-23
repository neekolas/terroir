import { dashboard, requireEditable } from "../ownership";
import {
  evaluateGitHubOidcTrust,
  scopes,
  events,
  type Policy,
  type Scope,
  type Target,
} from "@terroir-infra/oidc";
import { beginCredential, finishMutation, recordDenial } from "../events";
import { limitAddress } from "../limits";
import { fail, id, type App, type Ctx, type Row, type Principal } from "../platform";
import { requirePermission } from "./authorization";
import { createPolicy, updatePolicy } from "./lifecycle";
import { digest, now, object, payload, string, strings, verify } from "./common";
import { db, newToken, rulesFor, type Admission } from "./credentials";

function scope(value: unknown): Scope {
  if (!scopes.includes(value as Scope)) fail(400, "Invalid permission");
  return value as Scope;
}
function ttl(value: unknown) {
  if (value === undefined) return 900;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 60 || value > 900)
    fail(400, "Invalid token lifetime");
  return value;
}
function numericId(value: unknown) {
  const identifier = string(value);
  if (!/^\d+$/.test(identifier)) fail(422, "Expected a numeric ID");
  return identifier;
}
function policy(ruleId: string, data: Row): Policy {
  const allowed = strings(data.events);
  if (!allowed.length || allowed.some((e) => !events.includes(e)))
    fail(422, "Invalid GitHub event");
  if (data.enabled !== undefined && typeof data.enabled !== "boolean")
    fail(422, "Invalid enabled value");
  if (data.id !== undefined && data.id !== ruleId) fail(422, "Trust rule ID must match the URL");
  const rule: Policy = {
    id: ruleId,
    revision: id("rev"),
    name: string(data.name),
    enabled: data.enabled !== false,
    workspace_id: data.workspace_id == null ? null : string(data.workspace_id),
    project_id: data.project_id == null ? null : string(data.project_id),
    repository_pattern: string(data.repository_pattern),
    repository_id: numericId(data.repository_id),
    repository_owner_id: numericId(data.repository_owner_id),
    workflow_ref_pattern: string(data.workflow_ref_pattern, 512),
    ref_pattern: string(data.ref_pattern),
    environment: data.environment == null ? null : string(data.environment),
    events: allowed,
    max_permission: scope(data.max_permission),
    token_ttl_seconds: ttl(data.token_ttl_seconds),
  };
  // An ignored typo could enable a rule or drop its environment constraint.
  if (Object.keys(data).some((key) => key !== "managed" && !Object.hasOwn(rule, key)))
    fail(422, "Unknown GitHub trust rule field");
  return rule;
}
function parseRule(row: { policy: string }): Policy & { managed?: boolean } {
  return JSON.parse(row.policy);
}
async function ruleRoute(c: Ctx) {
  const ruleId = c.req.param("ruleId");
  const session = c.var.db;
  const browser = dashboard(c);
  if (c.req.method !== "GET" || c.var.principal.kind !== "management")
    await requirePermission(c, "owner");
  if (!ruleId)
    return c.json(
      (
        await session
          .prepare("SELECT policy FROM github_oidc_trust_rules ORDER BY id")
          .all<{ policy: string }>()
      ).results.map(parseRule),
    );
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(ruleId)) fail(422, "Invalid rule identifier");
  if (c.req.method === "PUT") {
    // A full PUT can create a policy. Capture the revision before waiting for
    // the body so a delayed replacement cannot recreate a deleted trust rule.
    const previous = await session
      .prepare("SELECT policy FROM github_oidc_trust_rules WHERE id=?")
      .bind(ruleId)
      .first<{ policy: string }>();
    const input = await payload(c);
    await requirePermission(c, "owner");
    const current = previous && parseRule(previous);
    // Browser dialogs pin the revision they displayed. Null means create only.
    // Terraform may omit the revision on its declarative PUT.
    if ((browser || input.revision !== undefined) && input.revision !== (current?.revision ?? null))
      fail(409, "Trust rule changed. Reload and try again.");
    requireEditable(c, current?.managed);
    const r = { ...policy(ruleId, input), managed: !browser };
    if (!r.project_id && !r.workspace_id) fail(422, "Specify a project or workspace");
    if (
      r.project_id &&
      !(await session.prepare("SELECT 1 FROM projects WHERE id=?").bind(r.project_id).first())
    )
      fail(422, "Unknown project");
    if (r.workspace_id) {
      const ws = await session
        .prepare("SELECT project_id, bootstrap FROM workspaces WHERE id=?")
        .bind(r.workspace_id)
        .first<Target>();
      if (!ws || (r.project_id && ws.project_id !== r.project_id))
        fail(422, "Invalid workspace or project");
      if (
        ws.bootstrap &&
        (r.events.some((e) => e !== "push") ||
          r.max_permission !== "queue" ||
          r.workflow_ref_pattern.includes("*") ||
          r.ref_pattern.includes("*"))
      )
        fail(422, "Bootstrap requires queue access on a specific push ref and workflow");
    }
    if (current && JSON.stringify({ ...r, revision: current.revision }) === previous?.policy) {
      const live = await session
        .prepare("SELECT 1 FROM github_oidc_trust_rules WHERE id=? AND revision=?")
        .bind(ruleId, current.revision)
        .first();
      if (!live) fail(409, "Trust rule changed. Reload and try again.");
      return c.json(current);
    }
    const fields = [r.project_id, r.workspace_id, JSON.stringify(r), r.revision, ruleId];
    const write = current
      ? session.prepare(updatePolicy).bind(...fields, current.revision)
      : session.prepare(createPolicy).bind(...fields);
    if (!(await write.first())) fail(409, "Trust rule changed. Reload and try again.");
    return c.json(r);
  }
  if (c.req.method === "DELETE") {
    if (browser) {
      const revision = c.req.raw.body && (await payload(c)).revision;
      await requirePermission(c, "owner");
      const rule = await session
        .prepare("SELECT policy FROM github_oidc_trust_rules WHERE id=?")
        .bind(ruleId)
        .first<{ policy: string }>();
      requireEditable(c, rule && parseRule(rule).managed);
      if (
        typeof revision !== "string" ||
        !(await session
          .prepare(
            "DELETE FROM github_oidc_trust_rules WHERE id=? AND revision=? AND coalesce(json_extract(policy,'$.managed'),0)=0 RETURNING id",
          )
          .bind(ruleId, revision)
          .first())
      )
        fail(409, "Trust rule changed. Reload and try again.");
    } else {
      await session.prepare("DELETE FROM github_oidc_trust_rules WHERE id=?").bind(ruleId).run();
    }
    return c.body(null, 204);
  }
  const row = await session
    .prepare("SELECT policy FROM github_oidc_trust_rules WHERE id=?")
    .bind(ruleId)
    .first<{ policy: string }>();
  if (!row) fail(404, "Rule not found");
  return c.json(parseRule(row));
}
async function simulate(c: Ctx) {
  const input = await payload(c);
  const ws = string(input.workspace_id);
  await requirePermission(c, "admin", ws);
  const target = await db(c.env)
    .prepare("SELECT id,project_id,bootstrap FROM workspaces WHERE id=?")
    .bind(ws)
    .first<Target>();
  if (!target) fail(404, "Workspace not found");
  return c.json(
    evaluateGitHubOidcTrust(
      await rulesFor(c.env, target),
      target,
      object(input.claims),
      scope(input.requested_permission),
      ttl(input.requested_ttl_seconds),
    ),
  );
}
async function exchange(c: Ctx) {
  await limitAddress(c);
  const started = Date.now();
  const env = c.env;
  const anonymous: Principal = { id: "github", name: "GitHub Actions", kind: "ci", owner: false };
  async function deny(status: 400 | 401 | 403, reason: string, details?: Row) {
    await recordDenial(env, anonymous, "ci.oidc_exchange_denied", "github", {
      ...details,
      reason,
      latencyMs: Date.now() - started,
    });
    return c.json({ error: reason }, status);
  }
  if (c.req.header("Authorization") || c.req.header("Cf-Access-Jwt-Assertion"))
    return deny(400, "invalid_request");
  const input = await payload(c);
  if (typeof input.jwt !== "string" || typeof input.workspace !== "string")
    return deny(400, "invalid_request");
  if (input.organization !== undefined && input.organization !== env.ORG_NAME)
    return deny(403, "trust_rule_denied");
  const claims = await verify(env, input.jwt, "github");
  if (
    !claims ||
    !["actor", "sha", "run_id", "run_attempt", "jti"].every(
      (k) => typeof claims[k] === "string" && claims[k].length > 0,
    )
  )
    return deny(401, "invalid_token");
  // Check every field before the lookup. Afterwards the reply must not depend
  // on whether the workspace exists.
  const permission = scope(input.permission);
  const lifetime = ttl(input.ttl_seconds);
  const session = db(env);
  const target = await session
    .prepare("SELECT id,project_id,bootstrap FROM workspaces WHERE name=?")
    .bind(input.workspace)
    .first<Target>();
  if (!target) return deny(403, "trust_rule_denied");
  const evaluated = evaluateGitHubOidcTrust(
    await rulesFor(env, target),
    target,
    claims,
    permission,
    lifetime,
  );
  // Only associate verified workflow claims with a known workspace. Keep
  // diagnostics in the audit log and the caller's denial deliberately generic.
  const source = {
    repository: claims.repository,
    ref: claims.ref,
    run_id: claims.run_id,
    run_attempt: claims.run_attempt,
    workspaceId: target.id,
    permission,
  };
  if (!evaluated.matched)
    return deny(403, "trust_rule_denied", { ...source, failure: evaluated.reason });
  const rule = evaluated.matched_rule;
  const ttlSeconds = evaluated.effective_ttl_seconds;
  const expiry = now() + ttlSeconds;
  const fields = [
    "sub",
    "repository",
    "repository_id",
    "repository_owner_id",
    "actor",
    "actor_id",
    "ref",
    "event_name",
    "sha",
    "run_id",
    "run_attempt",
    "workflow_ref",
    "workflow_sha",
    "job_workflow_ref",
    "job_workflow_sha",
    "environment",
  ];
  const admission: Admission = {
    workspaceId: target.id,
    projectId: target.project_id,
    scope: permission,
    rule: rule.id,
    revision: rule.revision,
    claims: Object.fromEntries(fields.map((k) => [k, claims[k]])),
  };
  const subject = "ci-" + (await digest(JSON.stringify(admission)));
  const jti = await digest(claims.jti!);
  const issued = await newToken(session, "ci", subject, expiry, null, { ...admission }, jti);
  const intent = await beginCredential(
    env,
    { ...anonymous, id: subject, name: String(claims.repository) },
    "ci.oidc_exchange_requested",
    target.id,
    {
      ...admission.claims,
      workspaceId: target.id,
      rule: rule.id,
      ruleRevision: rule.revision,
      permission,
    },
  );
  // Mint only if the proof is unused, then mark it used in the same transaction.
  // Only an acknowledged batch can distinguish a replay from our own commit.
  let minted;
  try {
    [, , minted] = await session.batch([
      session.prepare("DELETE FROM ci_oidc_jti_replay WHERE expires<=unixepoch()"),
      session.prepare(
        "DELETE FROM api_tokens WHERE kind IN ('ci','management') AND expires<=unixepoch()",
      ),
      issued.insert,
      session
        .prepare(
          "INSERT INTO ci_oidc_jti_replay(jti,expires) SELECT ?,? FROM api_tokens WHERE id=?",
        )
        .bind(jti, claims.exp! + 60, issued.tokenId),
    ]);
  } catch {
    fail(503, "Could not confirm token exchange. Retry with a fresh proof.");
  }
  if (!minted.results.length) {
    await finishMutation(env, intent, {
      action: "ci.oidc_exchange_denied",
      status: 409,
      reason: "jti_replayed",
      latencyMs: Date.now() - started,
    });
    return c.json({ error: "jti_replayed" }, 409);
  }
  await finishMutation(env, intent, {
    action: "ci.oidc_exchange_succeeded",
    status: 200,
    latencyMs: Date.now() - started,
  });
  const bookmark = session.getBookmark();
  return Response.json(
    {
      token: issued.token,
      token_id: issued.tokenId,
      // Stable across fresh proofs for the same job, scope and rule revision.
      subject_id: subject,
      token_type: "bearer",
      expires_at: new Date(expiry * 1000).toISOString(),
      ttl_seconds: ttlSeconds,
      trust_rule_id: rule.id,
      granted_permission: permission,
      scope: { organization: env.ORG_NAME, project_id: target.project_id, workspace_id: target.id },
    },
    {
      headers: {
        "Cache-Control": "no-store",
        ...(bookmark ? { "X-Terroir-D1-Bookmark": bookmark } : {}),
      },
    },
  );
}
export function registerTrust(app: App) {
  app.post("/api/v1/ci/token-exchange", exchange);
  for (const path of [
    "/api/v1/admin/github-oidc-trust-rules",
    "/api/internal/github-oidc-trust-rules",
  ]) {
    app.get(path, ruleRoute);
    app.post(path + "/test", simulate);
    app.on(["GET", "PUT", "DELETE"], path + "/:ruleId", ruleRoute);
  }
}

import { installAllows, installation } from "../state/install";
import {
  evaluateGitHubOidcTrust,
  type Claims,
  type Policy,
  type Scope,
  type Target,
} from "@terroir-infra/oidc";
import { fail, id, run, workspace, type Env, type Principal, type Row } from "../platform";
import { authorizeExecutor, livePhase, managementActive } from "../runs";
import { activeUserQuery, issueToken, liveAgent, liveToken, membershipState } from "./lifecycle";
import { digest, equal, now, secret, verify } from "./common";

type Kind = "user" | "organization" | "team" | "ci" | "management";
const prefixes = { user: "u", organization: "o", team: "t", ci: "ci", management: "mgmt" };
export type Token = {
  id: string;
  kind: Kind;
  subject: string;
  hash: string;
  expires: number | null;
  created: number;
  last_used: number | null;
  description: string | null;
  metadata: string;
};
export type User = {
  id: string;
  email: string;
  subject: string | null;
  disabled: number;
  assertion_iat: number;
  groups_expiry: number;
  groups_json: string;
  org_role: "member" | "admin";
};
type ExtendedEnv = Env & { BOOTSTRAP_TOKEN_EXPIRES_AT?: string };
export interface Admission {
  workspaceId: string;
  projectId: string;
  rule: string;
  revision: string;
  scope: Scope;
  claims: Claims;
}
interface LivePrincipal extends Principal {
  admission?: Admission;
}
export const db = (env: Env) => env.DB.withSession("first-primary");
export async function newToken(
  session: D1DatabaseSession,
  kind: Kind,
  subject: string,
  expires: number | null,
  description: string | null,
  metadata: Row = {},
  proofHash?: string,
) {
  const tokenId = id("at");
  const token = "tfc_" + prefixes[kind] + "_" + tokenId.slice(3) + "." + secret();
  const values = [
    tokenId,
    await digest(token),
    kind,
    subject,
    expires,
    description,
    JSON.stringify(metadata),
  ];
  let insert: D1PreparedStatement;
  if (kind === "ci") {
    if (!proofHash) throw new Error("Missing CI proof digest");
    insert = session.prepare(issueToken.ci).bind(...values, proofHash);
  } else if (kind === "user" && proofHash !== undefined)
    insert = session.prepare(issueToken.oauth).bind(...values, subject, proofHash, subject);
  else if (kind === "user" || kind === "team")
    insert = session.prepare(issueToken[kind]).bind(...values, subject);
  else
    insert = session
      .prepare(kind === "organization" ? issueToken.organization : issueToken.service)
      .bind(...values);
  return { tokenId, token, insert };
}
// The directory is authoritative for delegated roles. Access authenticates
// the subject and email, but a JWT claim or token scope cannot assign a role.
export function orgRole(env: Env, user: Pick<User, "email" | "org_role">) {
  return user.email === env.OWNER_EMAIL.toLowerCase() ? "owner" : user.org_role;
}

export function userPrincipal(env: Env, user: User): Principal {
  const role = orgRole(env, user);
  return {
    id: user.id,
    email: user.email,
    name: user.email,
    owner: role === "owner",
    orgRole: role,
    kind: "user",
  };
}
export async function activeUser(env: Env, userId: string) {
  const u = await db(env).prepare(activeUserQuery).bind(userId).first<User>();
  return u && userPrincipal(env, u);
}
async function asserted(env: Env, jwt: string, source: "console" | "mcp") {
  const claims = await verify(env, jwt, source);
  if (
    !claims ||
    (claims.type !== undefined && claims.type !== "app") ||
    typeof claims.email !== "string" ||
    typeof claims.sub !== "string" ||
    !claims.email.includes("@")
  )
    return null;
  return { claims, email: claims.email.toLowerCase() };
}
async function access(env: Env, jwt: string) {
  const verified = await asserted(env, jwt, "console");
  if (!verified) return null;
  const { claims, email } = verified;
  const session = db(env);
  const initial = await session
    .prepare("SELECT * FROM users WHERE email=? OR subject=?")
    .bind(email, claims.sub)
    .first<User>();
  const state = initial && membershipState(initial);
  if (state === "disabled" || (initial && initial.email !== email)) return null;
  if (state === "active" && initial?.subject !== claims.sub) return null;
  const signedGroups = (claims.custom as Row | undefined)?.groups ?? claims.groups;
  // Missing or truncated group assertions must not preserve old group membership.
  const groups = JSON.stringify(
    Array.isArray(signedGroups) ? signedGroups.filter((g) => typeof g === "string") : [],
  );
  // Older signed sessions may use the current cache, but cannot refresh it.
  // Re-inviting clears its expiry and keeps the iat floor for the next write.
  const cached =
    initial?.subject && initial.assertion_iat >= claims.iat! && initial.groups_expiry > 0;
  if (cached && initial.assertion_iat === claims.iat! && initial.groups_json !== groups)
    return null;
  const user = cached
    ? initial
    : await session
        .prepare(`INSERT INTO users(id,email,subject,groups_json,groups_expiry,assertion_iat)
 VALUES(?,?,?,?,?,?)
 ON CONFLICT(email) DO UPDATE SET subject=excluded.subject,groups_json=excluded.groups_json,
 groups_expiry=excluded.groups_expiry,assertion_iat=excluded.assertion_iat
 WHERE users.disabled=0 AND (users.subject IS NULL OR users.subject=excluded.subject)
 AND (users.assertion_iat<excluded.assertion_iat OR
      (users.assertion_iat=excluded.assertion_iat AND
        (users.groups_expiry=0 OR (users.groups_json=excluded.groups_json AND users.groups_expiry=excluded.groups_expiry))))
 RETURNING *`)
        .bind(id("user"), email, claims.sub, groups, claims.exp!, claims.iat!)
        .first<User>();
  if (!user) return null;
  return {
    ...userPrincipal(env, user),
    scope: "access:" + claims.exp,
  };
}
// The person behind an agent's sign-in at /mcp. Only their browser session can
// create a member or refresh groups, so an agent never changes who may do what.
export async function agentPerson(env: Env, jwt: string): Promise<Principal | null> {
  const verified = await asserted(env, jwt, "mcp");
  if (!verified) return null;
  const { claims, email } = verified;
  const user = await db(env)
    .prepare("SELECT * FROM users WHERE email=? AND subject=? AND disabled=0")
    .bind(email, claims.sub)
    .first<User>();
  if (!user) fail(403, "Sign in at " + env.APP_ORIGIN + " in a browser first, then connect again.");
  return agentPrincipal(user, "access:" + claims.exp);
}
function agentPrincipal(user: User, scope: string, agent?: string): Principal {
  const { id, email } = user;
  return { kind: "agent", id, email, name: email, owner: false, scope, agent };
}
async function bootRevoked(env: Env) {
  if (env.TERROIR_INSTALL_ID || !env.BOOTSTRAP_TOKEN_HASH) return true;
  return !!(await db(env)
    .prepare("SELECT 1 FROM bootstrap_revocations WHERE hash=?")
    .bind(env.BOOTSTRAP_TOKEN_HASH)
    .first());
}

// Revocation and state migration are separate steps. A lost revoke reply
// must neither reactivate day-zero credentials nor authorize management.
export async function bootstrapStatus(env: Env): Promise<"local" | "cutover"> {
  const current = await installation(env);
  if (env.TERROIR_INSTALL_ID && !current?.verified) return "local";
  if (!(await bootRevoked(env))) return "local";
  const workspaceId = await db(env)
    .prepare("SELECT id FROM workspaces WHERE bootstrap=1")
    .first<string>("id");
  if (!workspaceId) return "local";
  const { head, markerPending } = await workspace(env, workspaceId).stateInfo();
  return head && !markerPending ? "cutover" : "local";
}
async function bootstrap(env: ExtendedEnv): Promise<Principal | null> {
  const expiry = Number(env.BOOTSTRAP_TOKEN_EXPIRES_AT);
  if (
    !Number.isInteger(expiry) ||
    expiry <= now() ||
    expiry > now() + 7200 ||
    (await bootRevoked(env))
  )
    return null;
  return {
    kind: "boot",
    id: "bootstrap",
    name: "Bootstrap",
    owner: false,
    tokenId: await digest(env.BOOTSTRAP_TOKEN_HASH!),
  };
}
export async function rulesFor(env: Env, target: Target) {
  const { results } = await db(env)
    .prepare("SELECT policy FROM github_oidc_trust_rules WHERE workspace_id=? OR project_id=?")
    .bind(target.id, target.project_id)
    .all<{ policy: string }>();
  return results.map((r) => JSON.parse(r.policy) as Policy);
}
async function liveAdmission(
  env: Env,
  subject: string,
  admission: Admission,
): Promise<LivePrincipal | null> {
  const target = await db(env)
    .prepare("SELECT id,project_id,bootstrap FROM workspaces WHERE id=?")
    .bind(admission.workspaceId)
    .first<Target>();
  if (!target || target.project_id !== admission.projectId) return null;
  const evaluated = evaluateGitHubOidcTrust(
    await rulesFor(env, target),
    target,
    admission.claims,
    admission.scope,
    60,
  );
  if (
    !evaluated.matched ||
    evaluated.matched_rule.id !== admission.rule ||
    evaluated.matched_rule.revision !== admission.revision
  )
    return null;
  return {
    kind: "ci",
    id: subject,
    name: String(admission.claims.repository) + " #" + admission.claims.run_id,
    owner: false,
    scope: admission.scope,
    workspaceId: target.id,
    admission,
  };
}
async function resolveToken(env: Env, token: Token): Promise<Principal | null> {
  const { id: tokenId, subject, kind } = token;
  const metadata = JSON.parse(token.metadata);
  if (kind === "ci") {
    const principal = await liveAdmission(env, subject, metadata);
    return principal && { ...principal, tokenId };
  }
  if (kind === "management") {
    const { workspaceId, runId, phase } = metadata;
    if (
      !(await managementActive(env, workspaceId, runId, phase, subject, metadata.tokens === true))
    )
      return null;
    return {
      id: runId,
      kind,
      tokenId,
      name: "Bootstrap " + phase,
      workspaceId,
      scope: phase,
      manageTokens: phase === "apply" && metadata.tokens === true,
      owner: false,
    };
  }
  if (kind === "user") {
    const user = await activeUser(env, subject);
    return user && { ...user, tokenId, scope: metadata.tokens ? "tokens" : undefined };
  }
  if (kind === "team") {
    const name = await db(env)
      .prepare("SELECT name FROM teams WHERE id=?")
      .bind(subject)
      .first<string>("name");
    return name ? { id: subject, name, tokenId, kind, owner: false } : null;
  }
  return subject === env.ORG_NAME
    ? { id: subject, name: subject, kind, tokenId, owner: false }
    : null;
}

export async function revalidate(
  env: Env,
  p: LivePrincipal,
  continuing = false,
): Promise<Principal | null> {
  if (p.kind === "executor") {
    if (!p.workspaceId || !p.tokenId || (p.scope !== "plan" && p.scope !== "apply")) return null;
    return (await livePhase(env, p.workspaceId, p.id, p.scope, p.tokenId)) ? p : null;
  }
  if (continuing && p.kind === "ci" && p.admission) return liveAdmission(env, p.id, p.admission);
  if (p.kind === "agent" || (p.kind === "user" && !p.tokenId)) {
    if (!p.scope?.startsWith("access:") || (!continuing && !(Number(p.scope.slice(7)) > now())))
      return null;
    if (p.kind === "agent") {
      const person = await db(env).prepare(liveAgent).bind(p.id).first<User>();
      return person && agentPrincipal(person, p.scope, p.agent);
    }
    const user = await activeUser(env, p.id);
    return user && { ...user, scope: p.scope };
  }
  if (!p.tokenId) return null;
  if (p.kind === "boot") {
    const boot = await bootstrap(env);
    return boot?.tokenId === p.tokenId ? boot : null;
  }
  const token = await db(env).prepare(liveToken).bind(p.tokenId).first<Token>();
  if (!token || token.kind !== p.kind) return null;
  const current = await resolveToken(env, token);
  return current?.id === p.id ? current : null;
}

// Limit management credentials to provider endpoints. The plan receives no write method.
function managementRoute(path: string, method: string, phase: string) {
  if (phase !== "apply" && !["GET", "HEAD"].includes(method)) return false;
  if (
    /^\/api\/v1\/admin\/(github-oidc-trust-rules|team-bindings|oidc-providers|workload-identities|schedules)(\/|$)/.test(
      path,
    )
  )
    return true;
  if (!path.startsWith("/api/v2/")) return false;
  const resource = path.slice(8);
  if (method === "POST" && /^workspaces\/[^/]+\/actions\/safe-delete$/.test(resource))
    return phase === "apply";
  if (resource === "organizations" || resource === "admin/terraform-versions")
    return method === "GET";
  if (
    /^organizations\/[^/]+(\/(projects|teams|varsets|workspaces|team-tokens|authentication-token|entitlement-set|organization-memberships)(\/|$)|$)/.test(
      resource,
    )
  )
    return true;
  if (
    /^(projects|teams|team-workspaces|team-projects|organization-memberships|varsets|vars|authentication-tokens|run-triggers|account\/details)(\/|$)/.test(
      resource,
    )
  )
    return true;
  return /^workspaces\/[^/]+(\/(vars|varsets|run-triggers|relationships|remote-state-consumers|tag-bindings|effective-tag-bindings|settings)(\/|$)|$)/.test(
    resource,
  );
}
// Restrict machine credentials before routing. Each handler must still check its target.
function outputsRoute(resource: string) {
  return /^(organizations\/[^/]+\/workspaces\/[^/]+|workspaces\/[^/]+(\/current-state-version-outputs)?|state-version-outputs\/[^/]+|state-versions\/[^/]+\/outputs)$/.test(
    resource,
  );
}
function ciRoute(resource: string, method: string, scope: string) {
  if (method === "GET") {
    if (scope === "apply" && outputsRoute(resource)) return true;
    if (/^organizations\/[^/]+\/(runs\/queue|capacity)$/.test(resource)) return true;
    return /^(account\/details|organizations(\/[^/]+(\/(entitlement-set|projects|workspaces(\/[^/]+)?|runs))?)?|projects\/[^/]+|workspaces\/[^/]+(\/(configuration-versions|runs))?|configuration-versions\/[^/]+|runs\/[^/]+(\/(run-events|policy-checks|task-stages))?|(plans|applies)\/[^/]+)$/.test(
      resource,
    );
  }
  if (method !== "POST" || scope === "read") return false;
  if (
    /^(workspaces\/[^/]+\/configuration-versions|runs|runs\/[^/]+\/actions\/cancel)$/.test(resource)
  )
    return true;
  return scope === "apply" && /^runs\/[^/]+\/actions\/(apply|discard)$/.test(resource);
}
// The routes that MCP tools use. A new route stays out of reach until it is added here.
function agentRoute(resource: string, method: string) {
  if (method === "GET")
    return /^(organizations\/[^/]+\/(projects|workspaces(\/[^/]+)?)|workspaces\/[^/]+\/(all-vars|run-triggers|runs)|runs\/[^/]+)$/.test(
      resource,
    );
  return method === "POST" && /^runs(\/[^/]+\/actions\/(apply|cancel|discard))?$/.test(resource);
}
// Requests that a tool makes for its agent, inside this Worker. The key is the
// object itself, so nothing that a client sends can become one of these.
const delegated = new WeakMap<Request, Principal>();
export function delegate(request: Request, agent: Principal) {
  delegated.set(request, agent);
  return request;
}
export async function authenticate(request: Request, env: Env): Promise<Principal | null> {
  const { pathname } = new URL(request.url);
  const agent = delegated.get(request);
  if (agent) {
    if (!pathname.startsWith("/api/v2/") || !agentRoute(pathname.slice(8), request.method))
      fail(403, "Outside agent scope");
    return revalidate(env, agent);
  }
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  const authorization = request.headers.get("Authorization");
  if (!/^\/api\/(v2|v1\/admin)(\/|$)/.test(pathname)) {
    return assertion && !authorization ? access(env, assertion) : null;
  }
  if (assertion || !authorization) return null;
  const raw = /^Bearer ([^\s,]{1,2048})$/i.exec(authorization)?.[1];
  if (!raw) return null;
  if (raw.startsWith("tfc_boot_")) {
    return env.BOOTSTRAP_TOKEN_HASH && equal(await digest(raw), env.BOOTSTRAP_TOKEN_HASH)
      ? bootstrap(env)
      : null;
  }
  if (raw.startsWith("tfc_exec_")) {
    if (
      request.method !== "GET" ||
      !pathname.startsWith("/api/v2/") ||
      !outputsRoute(pathname.slice(8))
    )
      return null;
    const phase = await authorizeExecutor(env, raw);
    if (!phase) return null;
    return {
      id: phase.runId,
      name: "Executor",
      kind: "executor",
      tokenId: phase.receiptId,
      workspaceId: phase.workspaceId,
      scope: phase.phase,
      owner: false,
    };
  }
  const match = /^tfc_(u|t|o|ci|mgmt)_([A-Za-z0-9]{16,32})\.[\w-]{43}$/.exec(raw);
  if (!match) return null;
  const session = db(env);
  const token = await session
    .prepare(liveToken)
    .bind("at-" + match[2])
    .first<Token>();
  if (!token || prefixes[token.kind] !== match[1] || !equal(await digest(raw), token.hash))
    return null;
  const principal = await resolveToken(env, token);
  if (!principal) return null;
  if (
    principal.kind === "ci" &&
    (!pathname.startsWith("/api/v2/") ||
      !ciRoute(pathname.slice(8), request.method, principal.scope!))
  )
    fail(403, "Outside CI scope");
  if (
    principal.kind === "management" &&
    !managementRoute(pathname, request.method, principal.scope!)
  )
    fail(403, "Outside bootstrap management scope");
  if (!token.last_used || token.last_used < now() - 300)
    await session
      .prepare("UPDATE api_tokens SET last_used=unixepoch() WHERE id=?")
      .bind(token.id)
      .run();
  return principal;
}
export async function issueManagement(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: "plan" | "apply",
  receiptId: string,
  timeoutMinutes: number,
  manageTokens: boolean,
) {
  const session = db(env);
  const workspace = await session
    .prepare("SELECT 1 FROM workspaces WHERE id=? AND bootstrap=1")
    .bind(workspaceId)
    .first();
  const record = env.TERROIR_INSTALL_ID ? await run(env, runId).snapshot() : null;
  if (
    !workspace ||
    (record?.installation
      ? manageTokens || !(await installAllows(env, record, phase))
      : (await bootstrapStatus(env)) !== "cutover") ||
    !(await livePhase(env, workspaceId, runId, phase, receiptId))
  )
    fail(403, "Bootstrap management unavailable");
  const issued = await newToken(
    session,
    "management",
    receiptId,
    now() + (timeoutMinutes + 5) * 60,
    null,
    {
      workspaceId,
      runId,
      phase,
      tokens: phase === "apply" && manageTokens,
    },
  );
  await issued.insert.run();
  return issued.token;
}
export async function revokeManagement(env: Env, receiptId: string) {
  await db(env)
    .prepare("DELETE FROM api_tokens WHERE kind='management' AND subject=?")
    .bind(receiptId)
    .run();
}

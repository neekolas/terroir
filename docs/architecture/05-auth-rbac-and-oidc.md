# Architecture 05: Authentication, Granular RBAC, OIDC Workload Identity & R2 Audit Logging

**Document:** `docs/architecture/05-auth-rbac-and-oidc.md`  
**Status:** Engineering Design (v1.0 Implementation-Ready)  
**Last Updated:** December 16, 2026  
**Target Platform:** Cloudflare Workers (`workerd`), SQLite Durable Objects, D1 (Global Read Replication + Sessions), R2, Cloudflare Access, Cloudflare Secrets Store

---

## 1. Executive Summary & Security Architecture

`tfclone` operates as a self-hosted, single-organization Terraform Cloud control plane with strict separation across four security planes:

1. **Edge & CLI Authentication Plane:** Cloudflare Access provides sole SSO/MFA identity for the Web UI and `/oauth/authorize` via mandatory cryptographic verification of `Cf-Access-Jwt-Assertion` (never relying on `ctx.access` on Static Assets Workers). Path-scoped Bypass rules expose `/.well-known/*`, `/oauth/token`, `/api/v2/*`, and `/webhooks/github` directly to Bearer API tokens, PKCE exchanges, and HMAC-verified GitHub webhooks.
2. **Bounded Identity & Directory Store (D1 Read Replication + Sessions):** Users, Teams, Organization config, API token SHA-256 hashes, short-lived PKCE auth codes, OIDC issuer keys/provider templates, and compact directory projections reside in **Cloudflare D1** using `env.DB.withSession(bookmark)` (`first-unconstrained` for low-latency global edge auth reads; `first-primary` for revocations and RBAC mutations) with explicit bookmark propagation (`X-TFClone-D1-Bookmark`).
3. **Centralized 3-Tier Granular RBAC (`packages/rbac`):** Evaluates permissions across D1 (User → OrgRole + Teams), `ProjectDO` (Team → Project grants), and `WorkspaceDO` (Team → Workspace overrides), enforcing strict `401` vs. `403` vs. `404` responses and broadcasting real-time revocation tombstones via `OrgHubDO`.
4. **Dual OIDC & Unbounded R2 Audit Plane:** `packages/oidc` implements a self-hosted TFC OIDC issuer (`/.well-known/openid-configuration`, `/.well-known/jwks.json`, envelope-encrypted RS256 keys, provider templates for AWS, GCP, Anthropic, OpenAI, and Custom OIDC) alongside Cloudflare Workers `federatedCredential` / `oidcToken` bindings for control-plane outbound calls. All append-only audit logs stream asynchronously through `AuditSinkDO` to immutable time-partitioned compressed/encrypted JSONL files in **R2** — **never D1**.

```mermaid
flowchart TB
    subgraph Clients["Clients & External Callers"]
        Browser["Web UI (TanStack Start + DB)"]
        CLI["Stock Terraform CLI (>1.17)<br/>& hashicorp/tfe"]
        GH["GitHub Webhooks"]
        CloudIdP["Cloud Verifiers<br/>(AWS STS, GCP WIF, Anthropic, OpenAI)"]
    end

    subgraph Edge["Cloudflare Edge & Access"]
        AccessAllow["Cloudflare Access: Allow<br/>/*, /oauth/authorize"]
        AccessBypass["Cloudflare Access: Bypass<br/>/.well-known/*, /oauth/token,<br/>/api/v2/*, /webhooks/github"]
    end

    subgraph Worker["Control-Plane Worker (workerd)"]
        AuthMW["Auth Middleware<br/>Cf-Access-Jwt-Assertion (JWKS)<br/>5-Tier Bearer Token Hash<br/>HMAC-SHA256"]
        RBAC["packages/rbac<br/>3-Tier Policy Resolver"]
        OIDC["packages/oidc<br/>TFC OIDC Issuer + Templates"]
        FedCred["Workers federatedCredential<br/>(Control-Plane Outbound Only)"]
    end

    subgraph State["Authoritative State & Actors"]
        D1[("Cloudflare D1<br/>Global Read Replication<br/>withSession(bookmark)<br/>Users, Teams, Tokens, OIDC")]
        ProjDO["ProjectDO<br/>Project Grants & VarSets"]
        WsDO["WorkspaceDO<br/>Workspace Overrides, Locks, State"]
        RunDO["RunDO & RunnerDO<br/>Phase Token & OIDC Injection"]
        OrgHub["OrgHubDO<br/>Hibernated WS Fan-Out<br/>Revocation Tombstones"]
        AuditDO["AuditSinkDO<br/>Crash-Safe Batch Buffer"]
    end

    subgraph Root["Root Secrets & Immutable Archive"]
        Secrets["Cloudflare Secrets Store<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>Single active slot in v1.0; v1.1 rotation-ready"]
        R2[("Cloudflare R2<br/>audit/YYYY/MM/DD/HH/*.jsonl.gz<br/>+ SSE-C Encrypted .tfstate")]
    end

    Browser --> AccessAllow --> AuthMW
    CLI --> AccessBypass --> AuthMW
    GH --> AccessBypass --> AuthMW
    CloudIdP --> AccessBypass --> OIDC

    AuthMW <-->|"first-unconstrained /<br/>first-primary + bookmark"| D1
    AuthMW --> RBAC
    RBAC --> ProjDO
    RBAC --> WsDO
    RBAC -->|"Revocation RPC"| OrgHub
    OIDC -->|"Unwrap RS256 Key"| Secrets
    OIDC -->|"Mint Phase JWT"| RunDO
    AuthMW -.->|"Async Audit Events"| AuditDO
    RBAC -.->|"Async Audit Events"| AuditDO
    AuditDO -->|"Immutable Write-Once Flush"| R2
```

---

## 2. Identity & Org Config Storage: D1 Global Read Replication + Sessions vs. `OrgDO`

### 2.1 Architectural Decision Record: Why D1 (with Read Replication) Instead of a Single `OrgDO`

In the Noun-per-DO actor model (`ProjectDO`, `WorkspaceDO`, `RepoDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`), every high-contention, strongly-serialized domain noun owns its own Durable Object. However, **authentication and org-wide directory lookups** happen on *every single HTTP request* from globally distributed engineers, CI runners, and Terraform CLIs polling `/api/v2/runs/:id` every 1–2 seconds.

| Dimension | **Cloudflare D1 + Global Read Replication (`withSession`)** *(Selected)* | **Single Global `OrgDO` (DO SQLite)** *(Rejected)* |
| :--- | :--- | :--- |
| **Global Edge Auth Latency** | **Excellent (~1–5 ms read).** `first-unconstrained` serves `api_tokens`, `users`, and `teams` from the nearest global read replica to the calling Worker isolate. | **Poor for remote regions (+50–250 ms RTT).** Every single `/api/v2/*` request globally must traverse the WAN to the single DO's pinned region for token verification. |
| **Horizontal Read Throughput** | **High.** Read replicas absorb high-frequency Terraform CLI run-polling (`GET /runs/:id`), UI page loads, and token lookups horizontally. | **Single-threaded bottleneck.** One JS isolate + SQLite instance serializes all auth checks, token lookups, and catalog queries for the entire organization. |
| **Write Consistency & Revocation** | **Sequential read-your-writes via Sessions.** Using `first-primary` for writes (token revoke, RBAC update) and propagating `session.getBookmark()` via `X-TFClone-D1-Bookmark` guarantees causal consistency across subsequent reads without penalizing unrelated readers. | **Strong linearizable consistency** natively on every read/write without bookmark plumbing. |
| **Relational Queries & Search** | **Native SQL joins & indexes** for org-wide filtering (e.g., workspace tag search including Terraform 1.16+ uppercase key/value tags, user/team listing, token inventory). | Native SQLite inside DO, but all catalog queries contend with auth reads on the same single thread. |
| **Storage Ceiling Risk (10 GB)** | **Safe because strictly bounded.** Only low-cardinality org metadata lives in D1 (<50 MB even at 5,000 workspaces and 2,000 users). **Unbounded audit logs, run logs, and state blobs are strictly banned from D1** and live in R2. | Same 10 GB per-DO limit; also requires offloading audit logs and blobs to R2. |
| **Operational Resilience & Backups** | Built-in **D1 Time Travel** (30-day point-in-time recovery on Paid) and standard SQL migrations. | Requires custom snapshotting/export for point-in-time recovery across DO SQLite. |
| **Trade-off to Manage** | Must discipline all handlers to propagate `X-TFClone-D1-Bookmark` and use `first-primary` on revocation/RBAC writes and critical security transitions (e.g. PKCE code redemption, `apply` approval). | Zero replication lag logic, at the cost of a global single-point latency & throughput choke point. |

**Verdict:** Use **D1 with Global Read Replication** for bounded identity, token hashes, OIDC configs, and compact directory projections; use **Noun DOs** (`ProjectDO`, `WorkspaceDO`, etc.) as the single-threaded source of truth for mutable resource grants, locks, queues, and live streams; and use **R2** via `AuditSinkDO` for all unbounded append-only audit logs.

### 2.2 D1 Session & Bookmark Propagation Protocol

Every request entering the Control-Plane Worker opens a D1 session via `env.DB.withSession(...)` following [Cloudflare's D1 Read Replication Best Practices](https://developers.cloudflare.com/d1/best-practices/read-replication/):

- **Default Read Path (`first-unconstrained`):** When a request carries no bookmark and performs only read operations (e.g., `GET /api/v2/workspaces/:id`, `GET /api/v2/runs/:id`), open `env.DB.withSession("first-unconstrained")` to execute against the nearest global read replica.
- **Explicit Bookmark Continuation (`<bookmark>`):** If the request provides a bookmark in the `X-TFClone-D1-Bookmark` HTTP header, the `tfclone_d1_bookmark` cookie, or the WebSocket query parameter `?bookmark=...`, open `env.DB.withSession(bookmark)` so the replica guarantees it is caught up to at least that commit sequence before answering.
- **Security-Critical & Mutation Paths (`first-primary`):** Always open `env.DB.withSession("first-primary")` for:
  - Token creation, revocation, or expiration updates (`POST/DELETE /api/v2/.../authentication-tokens`)
  - PKCE authorization code issuance and single-use consumption (`POST /oauth/authorize`, `POST /oauth/token`)
  - RBAC membership or role changes (User `org_role`, Team memberships, IdP group sync writes)
  - High-privilege mutating gates (`apply` confirmation, `force-unlock`, `state rollback`, OIDC signing key rotation; and KEK rotation once introduced in v1.1) — ensuring a freshly revoked token or demoted user cannot slip through a stale replica window!
- **Bookmark Propagation Back to Clients:** After any D1 session executes a query, read `const nextBookmark = session.getBookmark()`. If present:
  - Set response header `X-TFClone-D1-Bookmark: <nextBookmark>` on all JSON / API responses.
  - Set cookie `tfclone_d1_bookmark=<nextBookmark>; Path=/; HttpOnly; SameSite=Lax; Secure` on Web UI / TanStack Start responses so subsequent SSR navigations and WebSocket upgrades to `OrgHubDO` automatically carry the causal watermark.

```typescript
// packages/db/session.ts
export type D1SessionMode = "read" | "write" | "critical-auth";

export interface RequestD1Context {
  session: D1DatabaseSession;
  getResponseBookmark(): string | null;
}

const BOOKMARK_HEADER = "X-TFClone-D1-Bookmark";
const BOOKMARK_COOKIE = "tfclone_d1_bookmark";
const BOOKMARK_RE = /^[a-zA-Z0-9._:-]{1,256}$/;

export function extractBookmark(request: Request): string | null {
  const headerVal = request.headers.get(BOOKMARK_HEADER)?.trim();
  if (headerVal && BOOKMARK_RE.test(headerVal)) return headerVal;

  const urlBookmark = new URL(request.url).searchParams.get("bookmark")?.trim();
  if (urlBookmark && BOOKMARK_RE.test(urlBookmark)) return urlBookmark;

  const cookieHeader = request.headers.get("Cookie");
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === BOOKMARK_COOKIE && v && BOOKMARK_RE.test(v)) return v;
    }
  }
  return null;
}

export function openD1Session(
  db: D1Database,
  request: Request,
  mode: D1SessionMode
): RequestD1Context {
  const clientBookmark = extractBookmark(request);
  const constraint: D1SessionBookmark =
    mode === "write" || mode === "critical-auth"
      ? "first-primary"
      : (clientBookmark ?? "first-unconstrained");

  const session = db.withSession(constraint);
  return {
    session,
    getResponseBookmark: () => session.getBookmark() ?? clientBookmark,
  };
}

export function attachBookmarkHeaders(
  headers: Headers,
  bookmark: string | null,
  isBrowserRequest: boolean
): void {
  if (!bookmark) return;
  headers.set(BOOKMARK_HEADER, bookmark);
  if (isBrowserRequest) {
    headers.append(
      "Set-Cookie",
      `${BOOKMARK_COOKIE}=${bookmark}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`
    );
  }
}
```

### 2.3 Bounded D1 Schema (Identity, RBAC Directory, Tokens & OIDC)

All tables below are strictly bounded in row count. Unbounded operational telemetry (audit logs, run logs, state blobs) is strictly excluded.

```sql
-- 0001_identity_rbac_oidc.sql

CREATE TABLE organizations (
  id                  TEXT PRIMARY KEY,              -- e.g. 'org-acme'
  name                TEXT NOT NULL UNIQUE,          -- e.g. 'acme-infra'
  email               TEXT NOT NULL,
  active_kek_id       TEXT NOT NULL DEFAULT 'v1',    -- Secrets Store KEK for small D1/DO secrets ('v1', 'v2', ...)
  active_sse_key_id   TEXT NOT NULL DEFAULT 'v1',    -- Secrets Store R2 SSE-C key for state/plan blobs ('v1', 'v2', ...)
  default_token_ttl_s INTEGER NOT NULL DEFAULT 7776000, -- 90 days
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE users (
  id                  TEXT PRIMARY KEY,              -- 'user-<ulid>'
  access_sub          TEXT NOT NULL UNIQUE,          -- Immutable Cloudflare Access JWT `sub`
  email               TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  org_role            TEXT NOT NULL CHECK (org_role IN ('owner', 'admin', 'member')),
  idp_groups_json     TEXT NOT NULL DEFAULT '[]',    -- Cached raw IdP/Access group names
  groups_synced_at    TEXT,
  disabled_at         TEXT,                          -- Non-null immediately blocks all auth
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX idx_users_email ON users(email);

CREATE TABLE teams (
  id                  TEXT PRIMARY KEY,              -- 'team-<ulid>'
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  name                TEXT NOT NULL,
  visibility          TEXT NOT NULL DEFAULT 'organization' CHECK (visibility IN ('secret', 'organization')),
  -- Org-level team permissions matching hashicorp/tfe `tfe_team.organization_access`
  manage_projects     INTEGER NOT NULL DEFAULT 0,
  manage_workspaces   INTEGER NOT NULL DEFAULT 0,
  manage_policies     INTEGER NOT NULL DEFAULT 0,
  manage_vcs_settings INTEGER NOT NULL DEFAULT 0,
  read_projects       INTEGER NOT NULL DEFAULT 0,
  read_workspaces     INTEGER NOT NULL DEFAULT 0,
  managed_by_iac      INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE(org_id, name)
);

CREATE TABLE team_memberships (
  team_id             TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source              TEXT NOT NULL CHECK (source IN ('manual', 'access_group', 'iac')),
  created_at          TEXT NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX idx_team_memberships_user ON team_memberships(user_id);

CREATE TABLE team_idp_group_mappings (
  id                  TEXT PRIMARY KEY,
  team_id             TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  idp_group_name      TEXT NOT NULL,                 -- Case-sensitive Access/IdP group name
  created_at          TEXT NOT NULL,
  UNIQUE(team_id, idp_group_name)
);
CREATE INDEX idx_idp_group_name ON team_idp_group_mappings(idp_group_name);

-- 5-tier partitioned API tokens (ONLY SHA-256 hashes stored, never plaintext)
CREATE TABLE api_tokens (
  id                  TEXT PRIMARY KEY,              -- 'at-<ulid>'
  tier                TEXT NOT NULL CHECK (tier IN ('user', 'team', 'org', 'exec', 'boot')),
  prefix              TEXT NOT NULL,                 -- 'tfc_u_', 'tfc_t_', 'tfc_o_', 'tfc_exec_', 'tfc_boot_'
  token_hash          TEXT NOT NULL UNIQUE,          -- Lowercase hex SHA-256 of full raw token
  description         TEXT NOT NULL DEFAULT '',
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  user_id             TEXT REFERENCES users(id) ON DELETE CASCADE,
  team_id             TEXT REFERENCES teams(id) ON DELETE CASCADE,
  -- For 'exec' tokens only: strict JSON scope { runId, workspaceId, phase, allowedOutputWorkspaceIds[] }
  exec_scope_json     TEXT,
  created_by_user_id  TEXT REFERENCES users(id),
  expires_at          TEXT,                          -- Mandatory for 'exec' and 'boot'; optional/policy for others
  revoked_at          TEXT,                          -- Non-null -> immediate 401
  last_used_at        TEXT,                          -- Debounced updates (>= 5 min interval)
  created_at          TEXT NOT NULL
);
CREATE INDEX idx_api_tokens_hash ON api_tokens(token_hash) WHERE revoked_at IS NULL;
CREATE INDEX idx_api_tokens_user ON api_tokens(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_api_tokens_team ON api_tokens(team_id) WHERE team_id IS NOT NULL;

-- Short-lived (60s TTL) single-use OAuth2 PKCE authorization codes for `terraform login`
CREATE TABLE oauth_authorization_codes (
  code_hash           TEXT PRIMARY KEY,              -- Hex SHA-256 of raw auth code
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id           TEXT NOT NULL,
  redirect_uri        TEXT NOT NULL,
  code_challenge      TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  expires_at          TEXT NOT NULL,                 -- ISO-8601, strictly now + 60s
  created_at          TEXT NOT NULL
);
CREATE INDEX idx_oauth_codes_exp ON oauth_authorization_codes(expires_at);

-- Self-hosted TFC OIDC Issuer RS256 keys (private key envelope-encrypted under Secrets Store KEK)
CREATE TABLE oidc_signing_keys (
  kid                 TEXT PRIMARY KEY,              -- e.g. 'tfclone-oidc-2026-12-01'
  alg                 TEXT NOT NULL DEFAULT 'RS256',
  status              TEXT NOT NULL CHECK (status IN ('staged', 'active', 'retiring', 'retired')),
  public_jwk_json     TEXT NOT NULL,                 -- Public { kty, use, alg, kid, n, e }
  -- Envelope-encrypted PKCS#8 DER private key (AES-256-GCM, AAD = 'oidc-signing-key:' || kid)
  kek_id              TEXT NOT NULL,                 -- e.g. 'v1' or 'v2'
  wrapped_dek_b64     TEXT NOT NULL,
  data_iv_b64         TEXT NOT NULL,
  ciphertext_b64      TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  activated_at        TEXT,
  retires_at          TEXT
);

-- Extensible OIDC Provider Templates & Bindings (AWS, GCP, Anthropic, OpenAI, Custom)
CREATE TABLE oidc_provider_configs (
  id                  TEXT PRIMARY KEY,              -- 'oidc-<ulid>'
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  name                TEXT NOT NULL,
  template_type       TEXT NOT NULL CHECK (template_type IN ('aws', 'gcp', 'anthropic', 'openai', 'custom')),
  tag                 TEXT NOT NULL,                 -- '' for default TFC_WORKLOAD_IDENTITY_TOKEN, else '<TAG>'
  audience            TEXT NOT NULL,
  phases_allowed      TEXT NOT NULL DEFAULT 'both' CHECK (phases_allowed IN ('plan', 'apply', 'both')),
  ttl_seconds         INTEGER NOT NULL DEFAULT 3600 CHECK (ttl_seconds BETWEEN 60 AND 7200),
  scope_type          TEXT NOT NULL CHECK (scope_type IN ('org', 'project', 'workspace')),
  scope_id            TEXT,                          -- NULL for 'org', projectId, or workspaceId
  config_json         TEXT NOT NULL,                 -- Provider-specific non-secret params (roleArns, providerPath, customClaims, filePath)
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE(org_id, name)
);

-- Compact directory projections for fast RBAC-filtered listing & TanStack DB snapshots
-- (Authoritative state & grants remain in ProjectDO / WorkspaceDO)
CREATE TABLE projects_index (
  id                  TEXT PRIMARY KEY,              -- 'prj-<ulid>'
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  managed_by_iac      INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  UNIQUE(org_id, name)
);

CREATE TABLE workspaces_index (
  id                  TEXT PRIMARY KEY,              -- 'ws-<ulid>'
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  project_id          TEXT NOT NULL REFERENCES projects_index(id),
  name                TEXT NOT NULL,
  execution_mode      TEXT NOT NULL DEFAULT 'remote',
  terraform_version   TEXT NOT NULL,
  auto_apply          INTEGER NOT NULL DEFAULT 0,
  locked              INTEGER NOT NULL DEFAULT 0,
  locked_by_json      TEXT,
  drift_status        TEXT NOT NULL DEFAULT 'unknown',
  current_run_id      TEXT,
  current_run_status  TEXT,
  tags_json           TEXT NOT NULL DEFAULT '[]',    -- Preserves case for TF 1.16+ key/value tags
  vcs_repo_id         TEXT,
  managed_by_iac      INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  UNIQUE(org_id, name)
);
CREATE INDEX idx_ws_index_project ON workspaces_index(project_id);
```

---

## 3. Cloudflare Access Edge SSO & Cryptographic Verification

### 3.1 Path-Scoped Cloudflare Access Topology

Stock Terraform CLI (`>1.17`) and GitHub webhooks cannot follow interactive HTML SSO redirects. `terraform/bootstrap` configures **reusable Cloudflare Access policies** via `/access/policies` (never legacy inline `reusable: false` policies) attached to path-scoped Access Applications on `tf.<domain>`:

| Path Pattern on `tf.<domain>` | Access Action | Policy Type & Purpose | Worker-Side Verification |
| :--- | :--- | :--- | :--- |
| `/*` (Web UI, TanStack Start SSR, static assets, `/ws/*`, `/api/internal/*`) | **Allow** | Reusable Org IdP + MFA / Device Posture policy (plus optional **Service Auth** policy for CI hitting internal endpoints via `CF-Access-Client-Id` / `CF-Access-Client-Secret`). | Mandatory cryptographic verification of `Cf-Access-Jwt-Assertion` header against `cdn-cgi/access/certs`. |
| `/oauth/authorize` | **Allow** | Same Reusable Org IdP + MFA policy as Web UI. | Mandatory `Cf-Access-Jwt-Assertion` verification before rendering Wireframe #10 consent or issuing a PKCE auth code. |
| `/.well-known/*` | **Bypass** | Public discovery (`terraform.json`, `openid-configuration`, `jwks.json`). | Unauthenticated, strictly read-only, edge-cached. |
| `/oauth/token` | **Bypass** | CLI loopback PKCE token exchange cannot send browser Access cookies. | Worker enforces single-use 60s code + constant-time PKCE `S256` verification + `redirect_uri` & `client_id` match. |
| `/api/v2/*` | **Bypass** | Stock `terraform` CLI and `hashicorp/tfe` send `Authorization: Bearer <token>`. | Worker validates **either** 5-tier Bearer token (SHA-256 lookup in D1) **or** valid `Cf-Access-Jwt-Assertion` (for browser SPA requests calling `/api/v2/*`). Requests with neither return `401`. |
| `/webhooks/github` | **Bypass** | GitHub Enterprise/Cloud webhook delivery. | Worker validates `X-Hub-Signature-256` via WebCrypto HMAC-SHA256 (`crypto.subtle.verify`) against envelope-decrypted webhook secret in `RepoDO`. |

### 3.2 Mandatory `Cf-Access-Jwt-Assertion` Verification (Why `ctx.access` Is Forbidden)

> **Critical Platform Constraint:** On Workers using **Workers Static Assets** (which `tfclone` uses for TanStack Start via `@cloudflare/vite-plugin`), Cloudflare's internal asset router sits in front of the user Worker and **does not propagate `ctx.access`**, leaving `ctx.access === undefined`. Likewise, `ctx.access` is not propagated across Service Bindings or Durable Object RPCs. Therefore, **`tfclone` MUST NEVER rely on `ctx.access` for authorization.**

Every browser/SSO request must pass through `verifyAccessJwt(request, env)` in `packages/auth/access.ts`:

1. **Extract Token:** Read strictly from the `Cf-Access-Jwt-Assertion` HTTP header (never fall back to unverified identity headers like `Cf-Access-Authenticated-User-Email`, and only inspect the `CF_Authorization` cookie for WebSocket upgrade handshakes where browsers cannot attach custom headers if Access didn't inject the header — still cryptographically verifying the exact same JWT!).
2. **Parse Header & Validate `alg`:** Reject anything where `header.alg !== "RS256"` or `header.kid` is missing (prevents `alg: none` and HS256 confusion attacks).
3. **Fetch & Cache JWKS:**
   - Source: `https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`
   - Two-tier cache: in-isolate `Map<kid, CryptoKey>` (TTL 5 min) backed by `caches.default` (TTL 5 min).
   - **Key Rotation Handling:** If `header.kid` is not found in cache, trigger a single-flight JWKS refresh (rate-limited to at most once every 30 seconds per isolate to prevent `kid`-spray DoS). If still absent, return `401 Unauthorized`.
4. **Verify Signature & Claims:**
   - Verify RS256 signature via `crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, sigBytes, signingInputBytes)`.
   - Assert `payload.iss === "https://" + env.CF_ACCESS_TEAM_DOMAIN` (exact match, no trailing slash).
   - Assert `Array.isArray(payload.aud) && payload.aud.includes(env.CF_ACCESS_AUD)` (prevents cross-application JWT replay from other Access apps on the same Cloudflare account).
   - Assert `now <= payload.exp + 30` and `(!payload.nbf || now + 30 >= payload.nbf)`.
   - Extract `sub` (immutable user ID — primary key in `users.access_sub`), `email`, `name`, and optional `custom` IdP claims.
5. **User Provisioning & Case-Sensitive Group Sync:**
   - Look up `users` by `access_sub` via D1 (`read` session).
   - If user is missing (first login) or `groups_synced_at` is older than 5 minutes:
     - Read IdP groups from JWT `custom.groups` (preferred when configured in Access OIDC/SAML claims) or call `https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/get-identity` forwarding `Cookie: CF_Authorization=<jwt>`.
     - Match groups **case-sensitively** against `team_idp_group_mappings.idp_group_name`.
     - Upsert `users` and reconcile `team_memberships WHERE source = 'access_group'` inside a `first-primary` D1 batch transaction.
     - If team memberships changed (especially removals), notify `OrgHubDO.notifyPermissionChanged(...)` immediately.
   - If `user.disabled_at !== null`, immediately return `401 Unauthorized`.

```typescript
// packages/auth/access.ts (core verification contract)
export interface VerifiedAccessIdentity {
  sub: string;
  email: string;
  name?: string;
  groups: string[];
  iat: number;
  exp: number;
}

export async function verifyAccessJwt(
  request: Request,
  env: Pick<Env, "CF_ACCESS_TEAM_DOMAIN" | "CF_ACCESS_AUD" | "MODE">
): Promise<VerifiedAccessIdentity | null> {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt) return null;

  const parts = jwt.split(".");
  if (parts.length !== 3) return null;

  const header = decodeJsonSegment<{ alg?: string; kid?: string }>(parts[0]);
  if (!header || header.alg !== "RS256" || !header.kid) return null;

  const key = await getAccessPublicKey(env.CF_ACCESS_TEAM_DOMAIN, header.kid);
  if (!key) return null;

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlDecode(parts[2]);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    signingInput
  );
  if (!valid) return null;

  const payload = decodeJsonSegment<Record<string, unknown>>(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const expectedIss = `https://${env.CF_ACCESS_TEAM_DOMAIN}`;
  const audList = Array.isArray(payload?.aud) ? payload.aud : [payload?.aud];

  if (
    !payload ||
    payload.iss !== expectedIss ||
    !audList.includes(env.CF_ACCESS_AUD) ||
    typeof payload.sub !== "string" ||
    typeof payload.exp !== "number" ||
    now > payload.exp + 30 ||
    (typeof payload.nbf === "number" && now + 30 < payload.nbf)
  ) {
    return null;
  }

  return {
    sub: payload.sub,
    email: String(payload.email ?? ""),
    name: typeof payload.name === "string" ? payload.name : undefined,
    groups: extractGroupsFromPayload(payload),
    iat: Number(payload.iat ?? now),
    exp: payload.exp,
  };
}
```

---

## 4. `terraform login` (`login.v1`) OAuth 2.0 + PKCE Protocol

### 4.1 Remote Service Discovery (`GET /.well-known/terraform.json`)

Served unauthenticated (Cloudflare Access Bypass) with `Content-Type: application/json` and `Cache-Control: public, max-age=300`:

```json
{
  "tfe.v2": "/api/v2/",
  "tfe.v2.1": "/api/v2/",
  "tfe.v2.2": "/api/v2/",
  "state.v2": "/api/v2/",
  "login.v1": {
    "client": "terraform-cli",
    "grant_types": ["authz_code"],
    "authz": "/oauth/authorize",
    "token": "/oauth/token",
    "ports": [10000, 10010]
  }
}
```

### 4.2 Authorization & Consent (`GET /oauth/authorize` & `POST /oauth/authorize`)

Protected by Cloudflare Access (**Allow** policy).

1. **Strict Parameter Validation (`GET /oauth/authorize`):**
   - `response_type` MUST equal `"code"`.
   - `client_id` MUST equal `"terraform-cli"` (or configured allowlisted CLI client ID).
   - `code_challenge_method` MUST equal `"S256"` (reject `plain` or omitted).
   - `code_challenge` MUST match `/^[A-Za-z0-9_-]{43,128}$/`.
   - `state` MUST be non-empty (`<= 512` chars).
   - **`redirect_uri` Loopback Pinning:** MUST parse cleanly as URL with `protocol === "http:"`, `hostname` strictly `"127.0.0.1"` or `"localhost"` (or `"[::1]"`), `port` an integer in `[10000, 10010]`, no username/password, and pathname matching `/^\/[A-Za-z0-9/_-]*$/`. Any violation returns HTTP `400 Bad Request` directly (never redirects to an untrusted URI).
2. **Consent Screen Rendering:**
   - Verifies `Cf-Access-Jwt-Assertion` and loads user + teams from D1.
   - Generates a short-lived HMAC-signed CSRF nonce bound to `(user.id, code_challenge, state)` and renders Wireframe #10 (`10-cli-login-device-auth.html`) displaying user email, org role, team badges, target loopback port, and token description/expiry.
3. **Code Issuance (`POST /oauth/authorize`):**
   - Re-verifies `Cf-Access-Jwt-Assertion` and CSRF nonce.
   - If user clicked **Deny**, redirects `302` to `${redirect_uri}?error=access_denied&state=${encodeURIComponent(state)}`.
   - If user clicked **Authorize CLI**:
     - Generates 32 random bytes (`crypto.getRandomValues`) encoded as base64url (`rawCode`).
     - Computes `codeHash = sha256Hex(rawCode)`.
     - Inserts into D1 `oauth_authorization_codes` using a **`first-primary`** session with `expires_at = now + 60s`.
     - Redirects `302` to `${redirect_uri}?code=${rawCode}&state=${encodeURIComponent(state)}` with `Cache-Control: no-store`.

### 4.3 Token Exchange (`POST /oauth/token`)

Configured with Cloudflare Access **Bypass** (`application/x-www-form-urlencoded`).

1. **Client ID Extraction (Basic Auth OR Form Body):**
   - RFC 6749 §2.3.1 & `hashicorp/terraform`'s OAuth2 client may pass `client_id` either inside the form body (`client_id=terraform-cli`) **or** via HTTP Basic Authentication (`Authorization: Basic <base64(client_id:)>` with empty password).
   - Parse both sources: if both are present and differ, reject with `400 { "error": "invalid_client" }`. If neither is present, reject with `400 { "error": "invalid_client" }`.
2. **Grant & Field Validation:**
   - Require `grant_type === "authorization_code"`, non-empty `code`, `code_verifier` (43–128 chars `[A-Za-z0-9._~-]`), and `redirect_uri`.
3. **Atomic Single-Use Consumption (`first-primary` D1 Session):**
   - Execute:
     ```sql
     DELETE FROM oauth_authorization_codes
     WHERE code_hash = ?1 AND expires_at > ?2
     RETURNING user_id, client_id, redirect_uri, code_challenge;
     ```
   - If zero rows returned (expired, unknown, or replayed code), emit `auth.cli_login_failed` audit event and return `400 { "error": "invalid_grant" }`.
4. **Constant-Time PKCE S256 Verification:**
   - Compute `computedChallenge = base64Url(await crypto.subtle.digest("SHA-256", utf8(code_verifier)))`.
   - Compare `computedChallenge` vs `row.code_challenge` using `crypto.subtle.timingSafeEqual` (after length check).
   - Verify exact `row.client_id === clientId` and `row.redirect_uri === redirectUri`.
   - Verify user is not disabled (`users.disabled_at IS NULL`).
5. **Mint `tfc_u_` User Token:**
   - Generate `tfc_u_<ulid>.<base64url(32 random bytes)>`.
   - Store `SHA-256(fullToken)` in `api_tokens` (`tier = 'user'`, `prefix = 'tfc_u_'`, `expires_at = now + org.default_token_ttl_s`) using the same `first-primary` session.
   - Emit `auth.cli_login` audit event asynchronously to `AuditSinkDO`.
   - Return `200 OK` with `Cache-Control: no-store`, `Pragma: no-cache`, and body:
     ```json
     {
       "access_token": "tfc_u_01JFK8...<secret>",
       "token_type": "bearer"
     }
     ```
   - *(Note: Terraform CLI writes `access_token` directly to `~/.terraform.d/credentials.tfrc.json` and does not request or process refresh tokens.)*

---

## 5. 5-Tier API Token Partitioning & Lifecycle

Every bearer token issued by `tfclone` uses a fixed, secret-scanner-friendly prefix that partitions blast radius, routing, and authorization semantics before any database query even runs.

### 5.1 Token Format & Prefix Partitioning

**Wire Format:** `<prefix><tokenId>.<secret>`  
- `<tokenId>`: lowercase Crockford ULID (`at_<ulid>` stripped or 26-char ULID) enabling log correlation without exposing secret material.
- `<secret>`: 32 bytes (256 bits) from `crypto.getRandomValues`, base64url-encoded (43 chars).
- **Database Storage:** Only `SHA-256(rawToken)` (hex-encoded) is stored in `api_tokens.token_hash`. Plaintext is returned **once** at creation and never persisted or logged.

| Tier | Prefix | Issuer / Endpoint | Principal Identity | Scope & Privileges | TTL & Revocation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. User Token** | `tfc_u_` | `terraform login` (`/oauth/token`) or `POST /api/v2/users/:id/authentication-tokens` | `user_id` | Inherits live User `org_role` + all User Team memberships → `ProjectDO` + `WorkspaceDO` grants. | Default 90d (org policy); user or org owner can revoke instantly; auto-invalidated if `users.disabled_at` set. |
| **2. Team Token** | `tfc_t_` | `POST /api/v2/teams/:id/authentication-tokens` (+ legacy `/teams/:id/authentication-token`) | `team_id` (no user) | Inherits **only** that single Team's org flags, `ProjectDO` grants, and `WorkspaceDO` overrides. Cannot manage other teams or user profiles. | Optional/policy expiry; multiple named tokens supported per team; instant revocation. |
| **3. Organization Token** | `tfc_o_` | `POST /api/v2/organizations/:org/authentication-token` | `org_id` | Org-level automation/CI identity (manages projects, workspaces, teams, variable sets, runs). Cannot bypass audit logging or perform offline KEK deletion. | Optional/policy expiry; single active token per TFE API spec (creating new replaces old atomically). |
| **4. Ephemeral Run Execution Token** | `tfc_exec_` | Minted internally by `RunDO` / `TerraformRunWorkflow` before starting `RunnerDO` container | `{ runId, workspaceId, phase }` | Strictly pinned to single `(runId, workspaceId, phase)`: authenticates stock `terraform` **`backend "http"`** (`GET`/`POST`/`LOCK`/`UNLOCK` against `WorkspaceDO`, which proxies SSE-C encrypted state to R2 — **zero R2 credentials or `ssecKey` ever enter the container**), downloads config tarball, streams `terraform -json` NDJSON logs to `RunDO`, and reads outputs from explicitly shared `remote_state_consumer_ids` workspaces (`data.tfe_outputs`). **Cannot** mutate workspace settings, RBAC, variables, or other workspaces. | Hard TTL = `phaseTimeout + 300s` (max 2h 5m); explicitly revoked by `RunDO` on phase exit or `force-cancel`. |
| **5. Bootstrap Token** | `tfc_boot_` | Generated once during Day-0 local seed (`terraform/bootstrap` Phase 1) | `bootstrap` | Full initial org/project/workspace/team/OIDC provisioning via `hashicorp/tfe` during Phase 1 → Phase 2 cutover. Blocked from normal runtime workspace applies once cutover completes. | Hard short TTL (2 hours); automatically revoked by `bootstrap` cutover helper upon `platform-bootstrap` state migration. |

### 5.2 Authentication Middleware & Anti-Amplification Rules

1. **Prefix Pre-Filter:** Reject any `Authorization: Bearer <token>` whose prefix is not in `{ tfc_u_, tfc_t_, tfc_o_, tfc_exec_, tfc_boot_ }` before touching D1 (`401 Unauthorized`).
2. **Hash Lookup + Constant-Time Verification:**
   - Compute `hash = sha256Hex(rawToken)`.
   - Query D1 (`first-unconstrained` for standard reads; `first-primary` for mutations/critical actions) for `api_tokens WHERE token_hash = ?1`.
   - Perform `crypto.subtle.timingSafeEqual(hexToBytes(hash), hexToBytes(row.token_hash))` as defense-in-depth, then verify `row.revoked_at IS NULL`, `(!row.expires_at || now < row.expires_at)`, and (for `tfc_u_`) `user.disabled_at IS NULL`.
3. **Debounced `last_used_at` Updates:** Terraform CLI polls `/api/v2/runs/:id` dozens of times per minute. To prevent D1 primary write amplification, only issue a background `ctx.waitUntil(...)` `UPDATE api_tokens SET last_used_at = ? WHERE id = ?` if `row.last_used_at` is null or older than **5 minutes**.
4. **Instant Revocation:** `DELETE /api/v2/authentication-tokens/:id` writes `revoked_at = now` on `first-primary`, returns the new `X-TFClone-D1-Bookmark`, emits `token.revoked` to `AuditSinkDO`, and notifies `OrgHubDO` if any active session/WS needs teardown.

---

## 6. Centralized 3-Tier Granular RBAC (`packages/rbac`)

All REST endpoints (`/api/v2/*`, `/api/internal/*`), TanStack Start server functions, and WebSocket handshakes (`OrgHubDO`, `RunDO`) delegate authorization exclusively to `packages/rbac`. No handler implements ad-hoc permission checks.

> **UI Presentation Note:** While this architecture document refers to the three evaluation layers internally as Tier 1 / Tier 2 / Tier 3, the Web UI presents this section cleanly as **`Projects & Permissions`** (`Permissions`) with zero "Tier 1/2/3" jargon exposed to end users.

### 6.1 Authoritative Data Ownership Across D1 & Noun DOs

| RBAC Tier | Authoritative Store | What It Holds | Consistency Model |
| :--- | :--- | :--- | :--- |
| **Tier 1: Org Role & Teams** | **D1** (`users`, `teams`, `team_memberships`) | `org_role` (`owner` \| `admin` \| `member`), user → `teamIds[]`, team org-level flags (`manage_projects`, `manage_workspaces`, `manage_vcs_settings`, `read_projects`, `read_workspaces`). | `env.DB.withSession(bookmark)` (`first-primary` on writes & critical gates). |
| **Tier 2: Project Access** | **`ProjectDO`** (SQLite table `project_team_grants`) | Per-team preset (`read` \| `write` \| `maintain` \| `admin` \| `custom`) + granular boolean flags for the project. | Single-threaded strong consistency in `ProjectDO` (1 DO per `projectId`). |
| **Tier 3: Workspace Access** | **`WorkspaceDO`** (SQLite table `workspace_team_grants`) | Per-team workspace preset (`read` \| `plan` \| `write` \| `admin` \| `custom`) + granular overrides matching `tfe_team_access`. | Single-threaded strong consistency in `WorkspaceDO` (1 DO per `workspaceId`). |

### 6.2 Granular Capability Schema & Preset Mappings

```typescript
// packages/rbac/types.ts
export type OrgRole = "owner" | "admin" | "member";

export type ProjectPreset = "read" | "write" | "maintain" | "admin" | "custom";
export type WorkspacePreset = "read" | "plan" | "write" | "admin" | "custom";

export interface EffectiveWorkspacePermissions {
  read_workspace: boolean;
  read_runs: boolean;
  plan: boolean;
  apply: boolean;
  lock_unlock: boolean;
  force_unlock: boolean;
  read_variables: boolean;      // Metadata & non-sensitive values ONLY (sensitive always write-only)
  manage_variables: boolean;
  read_state_outputs: boolean;  // `tfe_outputs` / output summary
  read_state_versions: boolean; // Download state / view redacted diff
  write_state_versions: boolean;// Local apply / `state push`
  manage_state_rollback: boolean;
  manage_schedules: boolean;
  manage_run_triggers: boolean;
  manage_workspace_settings: boolean;
  delete_workspace: boolean;
  manage_workspace_access: boolean;
}

export interface ProjectGrant {
  teamId: string;
  preset: ProjectPreset;
  // Project-level capabilities
  projectSettings: "read" | "update" | "delete";
  projectTeams: "none" | "read" | "manage";
  // Default workspace capabilities inherited by every workspace in this project
  createWorkspaces: boolean;
  deleteWorkspaces: boolean;
  moveWorkspaces: boolean;
  workspaceRuns: "read" | "plan" | "apply";
  workspaceVariables: "none" | "read" | "write";
  workspaceStateVersions: "none" | "read-outputs" | "read" | "write";
  workspaceLocking: boolean;
  manageStateRollback: boolean;
  manageSchedules: boolean;
}

export interface WorkspaceGrant {
  teamId: string;
  preset: WorkspacePreset;
  runs: "read" | "plan" | "apply";
  variables: "none" | "read" | "write";
  stateVersions: "none" | "read-outputs" | "read" | "write";
  workspaceLocking: boolean;
  manageStateRollback: boolean;
  manageSettings: boolean;
  deleteWorkspace: boolean;
}
```

**Built-In Project Presets (`tfe_team_project_access` parity):**
- **`read`:** `read_workspace`, `read_runs`, `read_variables`, `read_state_versions`.
- **`write`:** All `read` + `plan`, `apply`, `lock_unlock`, `manage_variables`, `write_state_versions`.
- **`maintain`:** All `write` + `create_workspaces`, `manage_schedules`, `manage_run_triggers`, `manage_workspace_settings`, `manage_state_rollback`.
- **`admin`:** All `maintain` + `delete_workspaces`, `force_unlock`, `manage_workspace_access`, `projectTeams: 'manage'`, `projectSettings: 'delete'`.

**Built-In Workspace Presets (`tfe_team_access` parity):**
- **`read`:** `runs: 'read'`, `variables: 'read'`, `stateVersions: 'read'`.
- **`plan`:** `runs: 'plan'`, `variables: 'read'`, `stateVersions: 'read'`.
- **`write`:** `runs: 'apply'`, `variables: 'write'`, `stateVersions: 'write'`, `workspaceLocking: true`.
- **`admin`:** All `write` + `force_unlock`, `manageStateRollback: true`, `manageSettings: true`, `deleteWorkspace: true`.

### 6.3 Deterministic Resolution Algorithm (`packages/rbac/resolve.ts`)

Given an authenticated `AuthPrincipal` and target `(projectId, workspaceId)`:

1. **Ephemeral `exec` Token Gate:**
   - If `principal.tier === "exec"`, ignore user/team tiers completely:
     - If `workspaceId === principal.execScope.workspaceId`, grant ONLY phase-appropriate execution actions (`plan`: `backend "http"` `GET` + config read + `RunDO` `terraform -json` streaming + plan upload; `apply`: `backend "http"` `GET`/`POST`/`LOCK`/`UNLOCK` against `WorkspaceDO` + saved-plan read + `RunDO` streaming). Containers never receive R2 credentials or `STATE_SSE_KEY_*`.
     - If `workspaceId ∈ principal.execScope.allowedOutputWorkspaceIds`, grant ONLY `read_state_outputs: true`.
     - Deny everything else.
2. **Org-Wide Superuser Short-Circuit:**
   - If `principal.tier === "boot"` or `principal.tier === "org"` or (`principal.tier === "user"` && `principal.orgRole === "owner"`): grant all workspace/project capabilities (subject to `boot` cutover guard).
   - If `principal.tier === "user"` && `principal.orgRole === "admin"`: grant project/workspace/team management capabilities (excluding owner-only KEK lifecycle deletion).
3. **Team Org-Level Capability Check:**
   - Check D1 `teams` rows for `principal.teamIds`: if any team has `manage_workspaces = 1`, grant full workspace management; if `read_workspaces = 1`, seed baseline `read` access.
4. **3-Tier Union Across `ProjectDO` and `WorkspaceDO`:**
   - Fetch in parallel via DO-RPC:
     - `projectGrants = await ctx.exports.ProjectDO.getByName(projectId).getGrantsForTeams(principal.teamIds)`
     - `workspaceGrants = await ctx.exports.WorkspaceDO.getByName(workspaceId).getGrantsForTeams(principal.teamIds)`
   - **Precedence Rule (HCP Terraform Compatible):**
     - Start with an all-false capability bitmap.
     - For each `teamId ∈ principal.teamIds`, take the **additive union (logical OR / highest ordinal level)** of that team's `ProjectGrant` (Tier 2) and `WorkspaceGrant` (Tier 3) — matching HCP Terraform's model where workspace grants layer additional permissions on top of project grants, and multi-team membership yields the union of all teams' grants.
     - *(Note: If an explicit workspace-level `custom` grant is marked `override_project = true` in internal RBAC settings, that team's Tier 3 grant replaces its Tier 2 project baseline for that specific workspace, enabling strict least-privilege exceptions for sensitive production workspaces without breaking `tfe_team_access` defaults.)*
5. **Effective Permission Simulator (`POST /api/internal/rbac/simulate`):**
   - Powers Wireframe #07 (`07-rbac-teams-projects.html`): runs the exact same resolver for any `(userId | teamId, projectId, workspaceId)` and returns both the final `EffectiveWorkspacePermissions` and the **provenance trace** (`[{ capability, grantedBy: 'org_role' | 'project_grant' | 'workspace_override', teamName, preset }]`).

### 6.4 Strict HTTP Status Semantics (`401` vs. `403` vs. `404`)

| Condition | HTTP Status | JSON:API Error Title | Rationale & `go-tfe` Parity |
| :--- | :--- | :--- | :--- |
| Missing/malformed `Authorization` header or `Cf-Access-Jwt-Assertion`, expired/revoked token, disabled user, invalid Access JWT signature | **`401 Unauthorized`** | `"unauthorized"` | `go-tfe` maps `401` → `ErrUnauthorized`; browser redirects to Access login. |
| Authenticated user lacks **any** read permission on a specific Project or Workspace (`GET /api/v2/workspaces/:id`, `GET /api/v2/projects/:id`) | **`404 Not Found`** | `"not found"` | Prevents resource enumeration / existence leakage; matches HCP Terraform & `go-tfe` (`ErrResourceNotFound`). |
| Authenticated user **can read** a workspace/project/org, but lacks write/plan/apply/lock/admin permission for the requested action (e.g., `read`-only user calling `POST .../actions/apply`, `POST .../actions/lock`, `PATCH /workspaces/:id`, or `member` calling org admin `/api/v2/organizations/:org/teams`) | **`403 Forbidden`** | `"forbidden"` | Explicit authorization failure with required capability logged in `AuditSinkDO` (`outcome: "deny"`). |
| Sensitive variable value requested on read | **`200 OK`** with `value: null`, `sensitive: true` | N/A | Write-only contract; plaintext never leaves server via API. |

### 6.5 Real-Time Revocation Tombstones via `OrgHubDO`

When an administrator mutates RBAC or disables a user:
1. Authoritative write commits (`first-primary` in D1 for User/Team membership, or `transactionSync()` in `ProjectDO` / `WorkspaceDO`).
2. Caller invokes `OrgHubDO.notifyPermissionChanged({ affectedUserIds, projectId, workspaceId, d1Bookmark })` via DO-RPC.
3. `OrgHubDO` re-evaluates authorized project/workspace sets for each connected `affectedUserId` (using `d1Bookmark` so it never reads stale D1 state):
   - For every newly **revoked** `workspaceId`, `projectId`, or active `runId`, `OrgHubDO` immediately sends `{ type: "DELTA", delta: { collection, op: "delete", key } }` tombstones over every Hibernated WebSocket tagged `user:<userId>`.
   - If the user has an open live log WebSocket on a revoked workspace's `RunDO`, `OrgHubDO` invokes `RunDO.disconnectUser(userId)` which closes the socket with code `4003` (`"Permission revoked"`).
   - For newly **granted** resources, `OrgHubDO` sends `{ type: "RESYNC_COLLECTION", collection: "workspaces", d1Bookmark }` so the user's TanStack DB client fetches the newly visible rows immediately.

---

## 7. Dual OIDC Architecture (`packages/oidc`)

`tfclone` separates **workload identity for Terraform runs** (Plane A) from **control-plane Worker identity** (Plane B).

| Dimension | **Plane A: Self-Hosted TFC OIDC Issuer (`packages/oidc`)** | **Plane B: Cloudflare Workers `federatedCredential` / `oidcToken`** |
| :--- | :--- | :--- |
| **Consumer** | Ephemeral `RunnerDO` Container executing `terraform plan` / `apply`. | Control-Plane Worker making outbound API calls. |
| **Subject (`sub`)** | Dynamic per workspace & phase: `organization:<org>:project:<proj>:workspace:<ws>:run_phase:<plan\|apply>`. | Static per Worker script: `worker:<script-tag>` (`:dev` suffix in remote local dev). |
| **Use Cases** | AWS STS `AssumeRoleWithWebIdentity`, GCP Workload Identity Federation, Anthropic/OpenAI provider auth, Vault/Azure/Custom OIDC inside Terraform runs. | Optional AWS/GCP KMS envelope backing for control plane, optional Anthropic/OpenAI API calls for control-plane features (e.g., AI plan risk summaries) without static keys. |
| **Why Both Exist** | Cloud IAM trust policies MUST isolate Workspace A from Workspace B and read-only `plan` roles from write `apply` roles. | Eliminates static secrets from Worker `env` for control-plane-level integrations. |

### 7.1 Plane A: Self-Hosted TFC OIDC Issuer

#### Discovery & Static/Edge-Cached JWKS Endpoints (Access Bypass)

1. **`GET /.well-known/openid-configuration`** (`Cache-Control: public, max-age=300`):
   ```json
   {
     "issuer": "https://tf.acme.internal",
     "jwks_uri": "https://tf.acme.internal/.well-known/jwks.json",
     "response_types_supported": ["id_token"],
     "subject_types_supported": ["public"],
     "id_token_signing_alg_values_supported": ["RS256"],
     "claims_supported": [
       "sub", "aud", "exp", "iat", "iss", "jti", "nbf",
       "terraform_organization_id", "terraform_organization_name",
       "terraform_project_id", "terraform_project_name",
       "terraform_workspace_id", "terraform_workspace_name",
       "terraform_full_workspace", "terraform_run_id", "terraform_run_phase"
     ]
   }
   ```
2. **`GET /.well-known/jwks.json`** (`Cache-Control: public, max-age=300, stale-while-revalidate=60`):
   - Queries `oidc_signing_keys WHERE status IN ('staged', 'active', 'retiring')` via D1 (`first-unconstrained`) and caches the serialized JSON response in Cloudflare Cache API (`caches.default`) for 300s (explicitly purged on key staging/retirement).
   - Every key entry carries an explicit `kid`, `kty: "RSA"`, `use: "sig"`, `alg: "RS256"`, `n`, and `e`:
     ```json
     {
       "keys": [
         {
           "kty": "RSA",
           "use": "sig",
           "alg": "RS256",
           "kid": "tfclone-oidc-2026-12-01",
           "n": "u7f9...",
           "e": "AQAB"
         }
       ]
     }
     ```

#### Envelope-Encrypted RS256 Private Key Storage & Zero-Downtime Rotation

Although Cloudflare Secrets Store supports secrets up to **65,536 bytes (65 KB)**, storing the OIDC signing keypair **Hybrid-PQ envelope-encrypted in D1** under our `X-Wing` (`ML-KEM-768 + X25519`) root key (`PQ_KEK_PRIV_V*` in Secrets Store, public key in D1 `pq_kek_keyring`) provides Harvest-Now-Decrypt-Later protection AND lets operators perform **zero-redeploy automated keypair rollover** (`staged -> active -> retiring -> retired`) via API/Workflow without adding new static Worker bindings in `cloudflare.config.ts` or consuming additional slots from the 100-secret account quota:

- **External OIDC Compatibility Note (RS256 Today, ML-DSA Ready):** Because external cloud IdPs (AWS STS, GCP Workload Identity, Azure Entra, Anthropic/OpenAI) currently require classical **RS256** JWT verification, minted short-lived `TFC_WORKLOAD_IDENTITY_TOKEN` JWTs use `RS256` by default while the RS256 private key at rest is **Hybrid-PQ encrypted** under `X-Wing` (`ML-KEM-768 + X25519` -> `AES-256-GCM`). Because `workerd` enables `webcrypto_modern_algorithms` natively, `packages/oidc` supports per-provider `ML-DSA-65` (FIPS 204) JWT signing as soon as target IdPs accept PQ JWTs.
- **In-Transit Encryption:** Cloudflare Edge TLS 1.3 negotiates hybrid post-quantum `X25519MLKEM768` automatically across all CLI, Web UI, Webhook, and Container traffic.

- **Storage:** Generate RSA-2048 (or RSA-3072) keypair via `crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])`. Export private key as `pkcs8` DER, generate a fresh 256-bit DEK, encrypt with AES-256-GCM using `AAD = "oidc-signing-key:" + kid`, wrap the DEK with active Secrets Store `KEK_V*`, and store in D1 `oidc_signing_keys`.
- **Zero-Downtime Key Rotation Lifecycle:**
  1. `staged`: Generate new keypair (`kid-new`), store in D1, purge `/.well-known/jwks.json` edge cache. New public key is immediately published to AWS/GCP/external verifiers.
  2. Wait ≥ 15 minutes (3× JWKS cache TTL) so external verifiers refresh JWKS.
  3. `active`: Atomically transition `kid-old` → `retiring` and `kid-new` → `active` (`first-primary`). All new runs sign with `kid-new`.
  4. `retired`: After `max_token_ttl (2h) + 1h` grace period, mark `kid-old` as `retired`, wipe its `ciphertext_b64` & `wrapped_dek_b64`, and purge JWKS cache.
- **Post-1.0 (v1.1) KEK Rotation Readiness:** Automated Secrets Store KEK / Hybrid PQ key rotation (`KeyRotationWorkflow` and rotation UI) is **deferred out of v1.0 into Post-1.0 (v1.1)**. Retaining `pq_kek_id` on `oidc_signing_keys` (bound to single active `PQ_KEK_PRIV_V1` in v1.0) ensures v1.1 `KeyRotationWorkflow` can re-wrap `oidc_signing_keys` with zero database schema migrations or trust-policy disruption. In the Web UI, the `OIDC` settings page stays focused on **Issuer/JWKS URLs and provider configurations only** (no mint-rate, key-custody, or rotation telemetry clutter).

#### JWT Claim Structure & Minting Contract

Right before `RunnerDO` invokes `plan` (and again with `run_phase: "apply"` right before `apply`), `packages/oidc/mint.ts` mints one JWT per matching `oidc_provider_configs` record (default + tagged providers):

```json
// JWT Header
{ "alg": "RS256", "typ": "JWT", "kid": "tfclone-oidc-2026-12-01" }

// JWT Payload
{
  "iss": "https://tf.acme.internal",
  "sub": "organization:acme-infra:project:core-networking:workspace:prod-us-east-1:run_phase:plan",
  "aud": "aws.workload.identity",
  "iat": 1797463200,
  "nbf": 1797463200,
  "exp": 1797466800,
  "jti": "01JFK9X2M4Z7Q8R9S0T1V2W3X4",
  "terraform_organization_id": "org-acme",
  "terraform_organization_name": "acme-infra",
  "terraform_project_id": "prj-01J...",
  "terraform_project_name": "core-networking",
  "terraform_workspace_id": "ws-01J...",
  "terraform_workspace_name": "prod-us-east-1",
  "terraform_full_workspace": "acme-infra/prod-us-east-1",
  "terraform_run_id": "run-9f3a8c",
  "terraform_run_phase": "plan"
}
```

### 7.2 Extensible OIDC Provider Templates (`packages/oidc/templates/`)

Every template compiles into injected runner environment variables and optional `/dev/shm` token files (`mode 0600`, destroyed when `RunnerDO` calls `this.destroy()`), delivered **strictly over the private DO-to-Container loopback `/execute` body** (never Dockerfile `ENV` or class-level `envVars`):

| Template (`template_type`) | Default Audience (`aud`) | Injected Env Vars & `/dev/shm` Files | Key Config Fields (`config_json`) & Trust Policy Pattern |
| :--- | :--- | :--- | :--- |
| **`aws`** (AWS STS) | `aws.workload.identity` | `TFC_WORKLOAD_IDENTITY_TOKEN` (or `_<TAG>`), `TFC_AWS_PROVIDER_AUTH=true`, `TFC_AWS_RUN_ROLE_ARN=<planRoleArn\|applyRoleArn>`, `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE=/dev/shm/tfc_oidc_aws_<tag>`, `AWS_ROLE_SESSION_NAME=tfclone-<runId>-<phase>` | `planRoleArn` (read-only IAM role), `applyRoleArn` (write IAM role). AWS IAM trust policy matches `StringEquals` on `tf.acme.internal:aud` and `StringLike` on `tf.acme.internal:sub` (`organization:acme-infra:project:core-networking:workspace:prod-*:run_phase:plan`). |
| **`gcp`** (GCP Workload Identity Federation) | `//iam.googleapis.com/projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<prov>` | `TFC_WORKLOAD_IDENTITY_TOKEN` (or `_<TAG>`), `TFC_GCP_PROVIDER_AUTH=true`, `TFC_GCP_WORKLOAD_PROVIDER_NAME`, `TFC_GCP_RUN_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_APPLICATION_CREDENTIALS=/dev/shm/tfc_gcp_creds_<tag>.json` (auto-generated external-account JSON pointing to `/dev/shm/tfc_oidc_gcp_<tag>`) | `workloadProviderName`, `planServiceAccountEmail`, `applyServiceAccountEmail`. GCP WIF attribute condition maps `assertion.terraform_workspace_id` and `assertion.terraform_run_phase`. |
| **`anthropic`** | Configured Anthropic OIDC federation audience (e.g., `https://api.anthropic.com/v1/oauth/token` or org federation URI) | `TFC_WORKLOAD_IDENTITY_TOKEN_ANTHROPIC` (or `_<TAG>`), optional `/dev/shm/tfc_oidc_anthropic_<tag>`, `ANTHROPIC_OIDC_ORG_ID`, `ANTHROPIC_FEDERATION_RULE_ID` | `organizationId`, `federationRuleId`, `serviceAccountId?`, `workspaceId?`. Enables Terraform runs provisioning Anthropic workspaces/keys/resources to exchange the run-scoped OIDC JWT without static `sk-ant-` keys. |
| **`openai`** | Configured OpenAI Workload Identity audience | `TFC_WORKLOAD_IDENTITY_TOKEN_OPENAI` (or `_<TAG>`), optional `/dev/shm/tfc_oidc_openai_<tag>`, `OPENAI_IDENTITY_PROVIDER_ID`, `OPENAI_SERVICE_ACCOUNT_ID` | `identityProviderId`, `serviceAccountId`. Enables Terraform runs managing OpenAI orgs/projects/service accounts to federate using short-lived run-phase JWTs without static `sk-` keys. |
| **`custom`** | User-defined URI/string | `TFC_WORKLOAD_IDENTITY_TOKEN_<TAG>` (sanitized `[A-Z0-9_]`), optional `customEnvVarName`, optional `filePath` under `/dev/shm/tfc_oidc_*` | `tag`, `audience`, `customClaims` (static string/boolean map merged without overriding reserved `iss`/`sub`/`aud`/`exp`/`terraform_*` claims), `ttlSeconds`, `phasesAllowed`, `writeFile: boolean`. |

**Security Guardrails on Templates:**
- Custom claims **cannot** overwrite reserved OIDC (`iss`, `sub`, `aud`, `iat`, `nbf`, `exp`, `jti`) or `terraform_*` claims.
- All minted JWT strings are registered in the `RunnerDO` log scrubber so any accidental `echo $TFC_WORKLOAD_IDENTITY_TOKEN` in a Terraform `local-exec` provisioner is redacted as `[REDACTED:OIDC_TOKEN]` before reaching `RunDO` or R2.
- If a workspace binds multiple OIDC providers, each gets a distinct `<TAG>` (`TFC_WORKLOAD_IDENTITY_TOKEN_AWS`, `TFC_WORKLOAD_IDENTITY_TOKEN_GCP`, `TFC_WORKLOAD_IDENTITY_TOKEN_ANTHROPIC`, etc.); at most one untagged default `TFC_WORKLOAD_IDENTITY_TOKEN` is permitted per workspace.

### 7.3 Plane B: Cloudflare Workers `federatedCredential` & `oidcToken` (Control-Plane Bindings)

For **control-plane-only** outbound integrations where the Worker itself is the caller (never per-workspace Terraform runs), declare native Cloudflare bindings in `cloudflare.config.ts`:

```typescript
// cloudflare.config.ts (optional control-plane federated bindings)
env: {
  // Optional: Back KEK operations with AWS KMS / GCP KMS without static cloud keys
  CONTROL_PLANE_AWS_KMS: bindings.federatedCredential({
    provider: "aws",
    roleArn: process.env.CF_CP_AWS_KMS_ROLE_ARN!,
    region: "us-east-1",
    dev: { remote: true },
  }),
  // Optional: Control-plane AI plan risk summaries (never given to Terraform containers)
  CONTROL_PLANE_ANTHROPIC: bindings.federatedCredential({
    provider: "anthropic",
    organizationId: process.env.ANTHROPIC_ORG_ID!,
    federationRuleId: process.env.ANTHROPIC_FEDERATION_RULE_ID!,
    dev: { remote: true },
  }),
  // Optional: Raw Worker OIDC JWT for custom internal control-plane services
  INTERNAL_AUDIT_OIDC: bindings.oidcToken({
    audience: "https://siem-ingest.acme.internal",
    alg: "RS256",
    dev: { remote: true },
  }),
}
```

- **Dev Isolation Guarantee:** Remote local dev (`dev: { remote: true }`) signs tokens with `sub: worker:<script-tag>:dev`, which production trust policies matching `worker:<script-tag>` strictly reject.

---

## 8. Unbounded Append-Only Audit Log (`AuditSinkDO` → R2, NEVER D1)

### 8.1 Architectural Invariant

**Audit logs MUST NEVER be written to D1.** D1 has a hard **10 GB per-database ceiling** and single-primary write throughput. Storing high-volume audit events (CLI auth, state reads, run transitions, RBAC changes, webhook verifications) in D1 risks both write contention on the primary and permanent database exhaustion. Instead, every security and state mutation emits structured events asynchronously to **`AuditSinkDO`** (optionally buffered through a Cloudflare Queue for burst absorption), which flushes immutable time-partitioned compressed JSONL archives to **Cloudflare R2**.

### 8.2 Audit Event Schema

```typescript
// packages/audit/types.ts
export type AuditAction =
  | "auth.access_login" | "auth.access_denied" | "auth.cli_login" | "auth.cli_login_failed"
  | "token.created" | "token.revoked" | "token.auth_failed"
  | "rbac.user_role_changed" | "rbac.team_changed" | "rbac.project_grant_changed"
  | "rbac.workspace_grant_changed" | "rbac.access_denied"
  | "workspace.created" | "workspace.updated" | "workspace.deleted"
  | "workspace.locked" | "workspace.unlocked" | "workspace.force_unlocked"
  | "state.uploaded" | "state.downloaded" | "state.diff_viewed" | "state.rolled_back" | "state.refused_staged"
  | "run.created" | "run.confirmed" | "run.discarded" | "run.canceled" | "run.force_canceled" | "run.completed"
  | "var.created" | "var.updated" | "var.deleted" | "varset.changed"
  | "oidc.key_staged" | "oidc.key_activated" | "oidc.key_retired" | "oidc.provider_changed" | "oidc.token_minted"
  | "kek.rotation_started" | "kek.rotation_completed" // Reserved for Post-1.0 (v1.1) KeyRotationWorkflow
  | "vcs.webhook_verified" | "vcs.webhook_rejected" | "bootstrap.cutover_completed";

export interface AuditEvent {
  event_id: string;                 // ULID (time-ordered, globally unique)
  ts: string;                       // ISO-8601 UTC millisecond precision
  org_id: string;
  actor: {
    type: "user" | "team_token" | "org_token" | "exec_token" | "boot_token" | "webhook" | "system";
    id: string;                     // userId, teamId, runId, or 'system'
    email?: string;
    token_id?: string;
    token_tier?: "user" | "team" | "org" | "exec" | "boot";
    ip?: string;
    cf_ray?: string;
  };
  action: AuditAction;
  target: {
    type: "org" | "project" | "workspace" | "run" | "state_version" | "variable" | "varset" | "team" | "user" | "token" | "oidc" | "kek" | "repo";
    id: string;
    project_id?: string;
    workspace_id?: string;
  };
  outcome: "allow" | "deny" | "error";
  http_status?: number;
  metadata: Record<string, string | number | boolean | null>; // Strictly scrubbed — NO secrets, tokens, or raw state!
}
```

### 8.3 `AuditSinkDO` Batching, R2 Partitioning & Daily Manifests

```mermaid
flowchart LR
    Callers["Worker Middleware + Noun DOs<br/>(ctx.waitUntil / Queue)"] -->|"append(AuditEvent[])"| Sink["AuditSinkDO<br/>(DO SQLite Crash-Safe Buffer)"]
    Sink -->|"Flush on alarm(30s)<br/>or 500 events / 512 KiB"| Gz["Gzip (optional KEK AES-GCM)<br/>Compute SHA-256 Digest"]
    Gz -->|"PUT onlyIf: etagDoesNotMatch:'*'"| Chunk["R2 Immutable Chunk<br/>audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz"]
    Gz -->|"ETag CAS Update"| Manifest["R2 Daily Manifest<br/>audit/YYYY/MM/DD/_manifest.json"]
```

1. **Crash-Safe Ingestion:** `AuditSinkDO` (sharded by 1 global sink for single-org v1.0, or `audit-sink-<0..3>` if write volume exceeds 1,000 events/s) writes incoming events into its local DO SQLite table `pending_events(event_id TEXT PRIMARY KEY, ts TEXT, payload_json TEXT)` and schedules `ctx.storage.setAlarm(Date.now() + 30_000)` if no alarm is armed.
2. **Flush Trigger:** Flushes whenever `pending_count >= 500`, buffered bytes `>= 512 KiB`, or the 30-second alarm fires.
3. **Immutable R2 Object Layout:**
   - **Chunk Key:** `audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz` (or `.jsonl.gz.enc` when audit encryption-at-rest under `KEK_V*` is enabled, with AAD `audit:<YYYY/MM/DD/HH>/<ulid>`).
   - **Write-Once Guarantee:** Uses R2 conditional write `onlyIf: { etagDoesNotMatch: "*" }`, preventing accidental overwrite of historical audit files.
   - **Daily Manifest (`audit/YYYY/MM/DD/_manifest.json`):** Updated via R2 ETag conditional write (`onlyIf: { etagMatches: prevEtag }`, retried on CAS conflict):
     ```json
     {
       "date": "2026-12-16",
       "updated_at": "2026-12-16T23:25:00.120Z",
       "total_events": 14820,
       "chunks": [
         {
           "key": "audit/2026/12/16/23/01JFK9Z...jsonl.gz",
           "sha256": "9c3a...f1",
           "event_count": 412,
           "min_ts": "2026-12-16T23:00:01.104Z",
           "max_ts": "2026-12-16T23:00:31.089Z",
           "actions": ["run.confirmed", "state.uploaded", "token.created"],
           "workspace_ids": ["ws-01J...", "ws-01K..."]
         }
       ]
     }
     ```
4. **Delete Local Buffer Only After R2 Commit:** `AuditSinkDO` deletes flushed rows from DO SQLite strictly after R2 `PUT` returns HTTP 200.

### 8.4 Audit Retrieval API (`GET /api/internal/audit`)

Powers Wireframe #08 (`08-oidc-security-keys.html` Audit tab) and SIEM export. Requires Org `owner` or `admin` role (`403` otherwise):

- **Query Parameters:** `from` (ISO-8601, default `-24h`), `to` (ISO-8601, default `now`), optional `action`, `actor_id`, `workspace_id`, `outcome`, `limit` (default `100`, max `500`), `cursor` (opaque base64url `{ key, lineOffset }`).
- **Execution Strategy (Memory-Safe Streaming):**
  1. Enumerate calendar dates across `[from..to]` (capped at 31 days per interactive query; longer ranges use async export).
  2. Fetch `audit/YYYY/MM/DD/_manifest.json` per day (falling back to `ARTIFACTS_BUCKET.list({ prefix: "audit/YYYY/MM/DD/" })` if a day's manifest is mid-write).
  3. **Prune chunks before reading** using each manifest entry's `[min_ts, max_ts]`, `actions[]`, and `workspace_ids[]` facets!
  4. Stream matching chunks in reverse chronological order through `DecompressionStream("gzip")` (and WebCrypto chunk decryption if `.enc`), line-splitting on `\n` so isolate heap stays well under 16 MiB even when scanning thousands of events.
  5. Return `{ events, nextCursor, scannedChunks }`.

---

## 9. Security Threat Model & Mitigations

| Threat / Attack Vector | Severity | Concrete Architectural Mitigation |
| :--- | :--- | :--- |
| **Access JWT Forgery / Cross-App Replay / `ctx.access` Bypass** | Critical | Never read `ctx.access` (undefined on Static Assets Workers). Always verify `Cf-Access-Jwt-Assertion` RS256 signature against cached `cdn-cgi/access/certs`, strictly pinning `iss`, exact `CF_ACCESS_AUD`, `exp`/`nbf`, and `alg === "RS256"`. |
| **Stale D1 Read Replica Accepting Revoked Token or Demoted User** | High | Token revocation, user disabling, and RBAC changes write with `first-primary` and propagate `X-TFClone-D1-Bookmark`. Critical mutating gates (`apply`, `force-unlock`, `rollback`, `oauth/token`) always open `first-primary` sessions. `OrgHubDO` pushes immediate WebSocket revocation tombstones and closes active `RunDO` log sockets. |
| **PKCE Authorization Code Interception / Open Redirect on `terraform login`** | High | `/oauth/authorize` strictly pins `redirect_uri` to `http://(127.0.0.1\|localhost):(10000..10010)/...`, enforces `S256` only, binds CSRF consent form to Access identity, expires codes in 60s, and consumes codes atomically (`DELETE ... RETURNING`) on `first-primary` with constant-time `timingSafeEqual` S256 verification. |
| **Cross-Workspace Ciphertext Transplant (D1/DO Tampering) & R2 Blob Encryption** | High | **Unified Hybrid PQ Wrapping (`X-Wing`: `ML-KEM-768 + X25519` → `AES-256-GCM`) under single active `PQ_KEK_PRIV_V1` (v1.1 rotation-ready via `pq_kek_id`):** (1) Small structured secrets in D1/DO SQLite (sensitive variables, OIDC RS256 private keys, GitHub webhook secrets) use AES-256-GCM envelope encryption with immutable context bound into WebCrypto AAD (`var:<wsId>:<varId>`, `oidc-signing-key:<kid>`), so transplanting ciphertext across workspaces fails GCM authentication. (2) Raw `.tfstate` JSON and plan blobs in R2 use **per-object R2 Native SSE-C (`ssecKey`)** wrapped under `PQ_KEK_PUB_V1` — zero custom binary formats, and containers never hold R2 credentials or `ssecKey`. |
| **Plan-to-Apply OIDC Privilege Escalation** | Critical | `packages/oidc` mints separate short-lived RS256 JWTs for `plan` (`run_phase:plan`) and `apply` (`run_phase:apply`), injected into isolated ephemeral `RunnerDO` microVMs destroyed via `this.destroy()` after each phase. AWS/GCP templates bind separate read-only plan roles and write apply roles. |
| **Secret Leakage in Logs, APIs, or Container Reuse** | Critical | Sensitive variables are write-only (`value: null` on read); OIDC JWTs and sensitive vars are delivered strictly via private loopback `/execute` body (never Dockerfile/envVars), written to `/dev/shm` mode `0600`, scrubbed from log streams before `RunDO`, and microVMs are hard-destroyed in `finally`. |
| **D1 10 GB Exhaustion / Audit Log Tampering** | High | Unbounded audit logs are strictly banned from D1. `AuditSinkDO` flushes immutable write-once `.jsonl.gz` objects (`onlyIf: { etagDoesNotMatch: "*" }`) to R2 with SHA-256 manifests and bucket retention policies. |
| **GitHub Webhook Spoofing / Replay** | High | `POST /webhooks/github` verifies `X-Hub-Signature-256` via `crypto.subtle.verify` (constant-time HMAC-SHA256) and deduplicates `X-GitHub-Delivery` UUIDs in `RepoDO` SQLite. |
| **Total Control-Plane / Access Lockout (Admin Self-Lockout)** | High | Raw `.tfstate` JSON for `platform-bootstrap` always resides in R2 encrypted natively via per-object R2 SSE-C wrapped under `PQ_KEK_PRIV_V1`. Strictly as an **operator CLI / runbook procedure** (never exposed in the Web UI), an operator with the offline escrowed X-Wing seed decapsulates the state's `ssecKey` and pulls raw state directly using standard `aws s3api get-object --sse-customer-algorithm AES256 --sse-customer-key ...` or runs stock local `terraform` with `backend "s3" { sse_customer_key = ... }` (see `06-frontend-sync-bootstrap-and-testing.md` §3.4). |

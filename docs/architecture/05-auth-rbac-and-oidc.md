# Architecture 05: Authentication, Granular RBAC, OIDC Workload Identity & R2 Audit Logging

**Document:** `docs/architecture/05-auth-rbac-and-oidc.md`  
**Status:** Engineering Design (v1.0 Implementation-Ready)  
**Last Updated:** December 16, 2026  
**Target Platform:** Cloudflare Workers (`workerd`), SQLite Durable Objects, D1 (Global Read Replication + Sessions), R2, Cloudflare Access, Cloudflare Secrets Store

---

## 1. Executive Summary & Security Architecture

`terroir` operates as a self-hosted, single-organization Terraform Cloud control plane with strict separation across four security planes:

1. **Edge & CLI Authentication Plane:** Cloudflare Access provides sole SSO/MFA identity for the Web UI and `/oauth/authorize` via mandatory cryptographic verification of `Cf-Access-Jwt-Assertion` (never relying on `ctx.access` on Static Assets Workers). Path-scoped Bypass rules expose `/.well-known/*`, `/oauth/token`, and `/api/*` (`/api/v2/*` TFC API and `/api/v1/ci/token-exchange` GitHub Actions Inbound OIDC token exchange, with optional Access Service Token outer layer) directly to Bearer API tokens, PKCE exchanges, and GitHub OIDC RS256 JWTs.
2. **Bounded Identity & Directory Store (D1 Read Replication + Sessions):** Users, Teams, Organization config, API token SHA-256 hashes (including short-lived 15-min `tfc_ci_` tokens), `github_oidc_trust_rules`, short-lived PKCE auth codes, outbound OIDC provider configs (zero self-hosted OIDC RSA signing keys), and compact directory projections reside in **Cloudflare D1** using `env.DB.withSession(bookmark)` (`first-unconstrained` for low-latency global edge auth reads; `first-primary` for revocations and RBAC mutations) with explicit bookmark propagation (`X-Terroir-D1-Bookmark`).
3. **Centralized 3-Tier Granular RBAC (`packages/rbac`):** Evaluates permissions across D1 (User → OrgRole + Teams), `ProjectDO` (Team → Project grants), and `WorkspaceDO` (Team → Workspace overrides), enforcing strict `401` vs. `403` vs. `404` responses and broadcasting real-time revocation tombstones via `OrgHubDO`.
4. **Inbound GitHub OIDC, Managed Outbound OIDC Gateway & Unbounded R2 Audit Plane:** `packages/oidc` implements **Inbound GitHub Actions OIDC verification** (`POST /api/v1/ci/token-exchange` against `https://token.actions.githubusercontent.com/.well-known/jwks` -> 15-min `tfc_ci_` token; full spec in [08-github-actions-and-inbound-oidc.md](./08-github-actions-and-inbound-oidc.md)) and **Outbound STS / RFC 8693 credential exchange codecs** backed 100% by **Cloudflare's Managed OIDC Issuer** (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`, and `/federated` for `federated_credentials`) inside a dedicated isolated **`terroir-oidc-gateway` Worker** (`apps/oidc-gateway/`, `workersDev: false`, zero public routes, private RPC `env.OIDC_GATEWAY`). Zero self-hosted OIDC RSA signing keys or `/.well-known/jwks.json` exist, and raw Cloudflare OIDC JWTs never leave the gateway or enter runner containers. All append-only audit logs stream asynchronously through `AuditSinkDO` to immutable time-partitioned compressed/encrypted JSONL files in **R2** — **never D1**.

```mermaid
flowchart TB
    subgraph Clients["Clients & External Callers"]
        Browser["Web UI (TanStack Start + DB)"]
        CLI["Stock Terraform CLI (>1.17)<br/>& hashicorp/tfe"]
        GHA["GitHub Actions<br/>(actions/terroir-auth & terroir-run)<br/>Inbound OIDC RS256 JWT"]
        CloudIdP["Cloud Verifiers<br/>(AWS STS, GCP WIF, Anthropic, OpenAI)"]
    end

    subgraph Edge["Cloudflare Edge & Access"]
        AccessAllow["Cloudflare Access: Allow<br/>/*, /oauth/authorize"]
        AccessBypass["Cloudflare Access: Bypass<br/>/.well-known/terraform.json, /oauth/token,<br/>/api/* (/api/v2/* + /api/v1/ci/token-exchange)"]
    end

    subgraph Worker["Control-Plane Worker (workerd · Zero oidc_tokens bindings)"]
        AuthMW["Auth Middleware<br/>Cf-Access-Jwt-Assertion (JWKS)<br/>6-Tier Bearer Token Hash (incl. tfc_ci_)<br/>GitHub OIDC JWKS Verifier"]
        RBAC["packages/rbac<br/>3-Tier Policy Resolver"]
        CredRelay["/internal/tf-credentials/v1/*<br/>tfc_exec_ Loopback Cred Refresh"]
    end

    subgraph Gateway["Isolated OIDC Gateway Worker (terroir-oidc-gateway)"]
        OIDCGW["workersDev: false · No Public Routes<br/>Private RPC env.OIDC_GATEWAY<br/>Static oidcToken & federatedCredential<br/>Cloudflare Managed OIDC -> STS Exchange<br/>(Raw JWT NEVER leaves gateway)"]
    end

    subgraph State["Authoritative State & Actors"]
        D1[("Cloudflare D1<br/>Global Read Replication<br/>withSession(bookmark)<br/>Users, Teams, Tokens, github_oidc_trust_rules, OIDC Configs")]
        ProjDO["ProjectDO<br/>Project Grants & VarSets"]
        WsDO["WorkspaceDO<br/>Workspace Overrides, Locks, State"]
        RunDO["RunDO & RunnerDO<br/>Phase Token & STS Cred Delivery"]
        OrgHub["OrgHubDO<br/>Hibernated WS Fan-Out<br/>Revocation Tombstones"]
        AuditDO["AuditSinkDO<br/>Crash-Safe Batch Buffer"]
    end

    subgraph Root["Root Secrets & Immutable Archive"]
        Secrets["Cloudflare Secrets Store<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>Single active slot in v1.0; v1.1 rotation-ready"]
        R2[("Cloudflare R2<br/>audit/YYYY/MM/DD/HH/*.jsonl.gz<br/>+ SSE-C Encrypted .tfstate")]
    end

    Browser --> AccessAllow --> AuthMW
    CLI --> AccessBypass --> AuthMW
    GHA --> AccessBypass --> AuthMW

    AuthMW <-->|"first-unconstrained /<br/>first-primary + bookmark"| D1
    AuthMW --> RBAC
    RBAC --> ProjDO
    RBAC --> WsDO
    RBAC -->|"Revocation RPC"| OrgHub
    CredRelay -->|"Private RPC<br/>mintRunCredentials()"| OIDCGW
    RunDO -->|"Private RPC<br/>mintRunCredentials()"| OIDCGW
    OIDCGW <-->|"Exchange 5m CF OIDC JWT<br/>(verified vs oidc.cloudflare.com)"| CloudIdP
    OIDCGW -.->|"Short-lived STS creds ONLY"| RunDO
    AuthMW -.->|"Async Audit Events"| AuditDO
    RBAC -.->|"Async Audit Events"| AuditDO
    AuditDO -->|"Immutable Write-Once Flush"| R2
```

---

## 2. Identity & Org Config Storage: D1 Global Read Replication + Sessions vs. `OrgDO`

### 2.1 Architectural Decision Record: Why D1 (with Read Replication) Instead of a Single `OrgDO`

In the Noun-per-DO actor model (7 DOs in v1.0: `ProjectDO`, `WorkspaceDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`; `RepoDO` for GitHub App webhooks is deferred post-1.0), every high-contention, strongly-serialized domain noun owns its own Durable Object. However, **authentication and org-wide directory lookups** happen on *every single HTTP request* from globally distributed engineers, CI runners, and Terraform CLIs polling `/api/v2/runs/:id` every 1–2 seconds.

| Dimension | **Cloudflare D1 + Global Read Replication (`withSession`)** *(Selected)* | **Single Global `OrgDO` (DO SQLite)** *(Rejected)* |
| :--- | :--- | :--- |
| **Global Edge Auth Latency** | **Excellent (~1–5 ms read).** `first-unconstrained` serves `api_tokens`, `users`, and `teams` from the nearest global read replica to the calling Worker isolate. | **Poor for remote regions (+50–250 ms RTT).** Every single `/api/v2/*` request globally must traverse the WAN to the single DO's pinned region for token verification. |
| **Horizontal Read Throughput** | **High.** Read replicas absorb high-frequency Terraform CLI run-polling (`GET /runs/:id`), UI page loads, and token lookups horizontally. | **Single-threaded bottleneck.** One JS isolate + SQLite instance serializes all auth checks, token lookups, and catalog queries for the entire organization. |
| **Write Consistency & Revocation** | **Sequential read-your-writes via Sessions.** Using `first-primary` for writes (token revoke, RBAC update) and propagating `session.getBookmark()` via `X-Terroir-D1-Bookmark` guarantees causal consistency across subsequent reads without penalizing unrelated readers. | **Strong linearizable consistency** natively on every read/write without bookmark plumbing. |
| **Relational Queries & Search** | **Native SQL joins & indexes** for org-wide filtering (e.g., workspace tag search including Terraform 1.16+ uppercase key/value tags, user/team listing, token inventory). | Native SQLite inside DO, but all catalog queries contend with auth reads on the same single thread. |
| **Storage Ceiling Risk (10 GB)** | **Safe because strictly bounded.** Only low-cardinality org metadata lives in D1 (<50 MB even at 5,000 workspaces and 2,000 users). **Unbounded audit logs, run logs, and state blobs are strictly banned from D1** and live in R2. | Same 10 GB per-DO limit; also requires offloading audit logs and blobs to R2. |
| **Operational Resilience & Backups** | Built-in **D1 Time Travel** (30-day point-in-time recovery on Paid) and standard SQL migrations. | Requires custom snapshotting/export for point-in-time recovery across DO SQLite. |
| **Trade-off to Manage** | Must discipline all handlers to propagate `X-Terroir-D1-Bookmark` and use `first-primary` on revocation/RBAC writes and critical security transitions (e.g. PKCE code redemption, `apply` approval). | Zero replication lag logic, at the cost of a global single-point latency & throughput choke point. |

**Verdict:** Use **D1 with Global Read Replication** for bounded identity, token hashes, OIDC configs, and compact directory projections; use **Noun DOs** (`ProjectDO`, `WorkspaceDO`, etc.) as the single-threaded source of truth for mutable resource grants, locks, queues, and live streams; and use **R2** via `AuditSinkDO` for all unbounded append-only audit logs.

### 2.2 D1 Session & Bookmark Propagation Protocol

Every request entering the Control-Plane Worker opens a D1 session via `env.DB.withSession(...)` following [Cloudflare's D1 Read Replication Best Practices](https://developers.cloudflare.com/d1/best-practices/read-replication/):

- **Default Read Path (`first-unconstrained`):** When a request carries no bookmark and performs only read operations (e.g., `GET /api/v2/workspaces/:id`, `GET /api/v2/runs/:id`), open `env.DB.withSession("first-unconstrained")` to execute against the nearest global read replica.
- **Explicit Bookmark Continuation (`<bookmark>`):** If the request provides a bookmark in the `X-Terroir-D1-Bookmark` HTTP header, the `terroir_d1_bookmark` cookie, or the WebSocket query parameter `?bookmark=...`, open `env.DB.withSession(bookmark)` so the replica guarantees it is caught up to at least that commit sequence before answering.
- **Security-Critical & Mutation Paths (`first-primary`):** Always open `env.DB.withSession("first-primary")` for:
  - Token creation, revocation, or expiration updates (`POST/DELETE /api/v2/.../authentication-tokens`)
  - PKCE authorization code issuance and single-use consumption (`POST /oauth/authorize`, `POST /oauth/token`)
  - RBAC membership or role changes (User `org_role`, Team memberships, IdP group sync writes)
  - High-privilege mutating gates (`apply` confirmation, `force-unlock`, `state rollback`, outbound OIDC provider config mutations; and KEK rotation once introduced in v1.1) — ensuring a freshly revoked token or demoted user cannot slip through a stale replica window!
- **Bookmark Propagation Back to Clients:** After any D1 session executes a query, read `const nextBookmark = session.getBookmark()`. If present:
  - Set response header `X-Terroir-D1-Bookmark: <nextBookmark>` on all JSON / API responses.
  - Set cookie `terroir_d1_bookmark=<nextBookmark>; Path=/; HttpOnly; SameSite=Lax; Secure` on Web UI / TanStack Start responses so subsequent SSR navigations and WebSocket upgrades to `OrgHubDO` automatically carry the causal watermark.

```typescript
// packages/db/session.ts
export type D1SessionMode = "read" | "write" | "critical-auth";

export interface RequestD1Context {
  session: D1DatabaseSession;
  getResponseBookmark(): string | null;
}

const BOOKMARK_HEADER = "X-Terroir-D1-Bookmark";
const BOOKMARK_COOKIE = "terroir_d1_bookmark";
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

-- 6-tier partitioned API tokens (ONLY SHA-256 hashes stored, never plaintext)
CREATE TABLE api_tokens (
  id                  TEXT PRIMARY KEY,              -- 'at-<ulid>'
  tier                TEXT NOT NULL CHECK (tier IN ('user', 'team', 'org', 'ci', 'exec', 'boot')),
  prefix              TEXT NOT NULL,                 -- 'tfc_u_', 'tfc_t_', 'tfc_o_', 'tfc_ci_', 'tfc_exec_', 'tfc_boot_'
  token_hash          TEXT NOT NULL UNIQUE,          -- Lowercase hex SHA-256 of full raw token
  description         TEXT NOT NULL DEFAULT '',
  org_id              TEXT NOT NULL REFERENCES organizations(id),
  user_id             TEXT REFERENCES users(id) ON DELETE CASCADE,
  team_id             TEXT REFERENCES teams(id) ON DELETE CASCADE,
  -- For 'ci' tokens (tfc_ci_, 15-min TTL): strict JSON scope { ruleId, repo, ref, scopeType, scopeId, preset }
  ci_scope_json       TEXT,
  -- For 'exec' tokens only: strict JSON scope { runId, workspaceId, phase, allowedOutputWorkspaceIds[] }
  exec_scope_json     TEXT,
  created_by_user_id  TEXT REFERENCES users(id),
  expires_at          TEXT,                          -- Mandatory for 'ci' (<= 15m), 'exec', and 'boot'; optional/policy for others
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

-- Outbound OIDC Provider Configs (Cloudflare Managed OIDC + Isolated terroir-oidc-gateway)
-- ZERO self-hosted OIDC RSA signing keys (`oidc_signing_keys`) exist in D1 or Secrets Store.
-- Cryptographic authority is 100% delegated to `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`
-- (and `/federated` for built-in `federatedCredential` bindings) via `apps/oidc-gateway`.
CREATE TABLE oidc_provider_configs (
  id                   TEXT PRIMARY KEY,             -- 'oidc-<ulid>'
  org_id               TEXT NOT NULL REFERENCES organizations(id),
  name                 TEXT NOT NULL,
  template_type        TEXT NOT NULL CHECK (template_type IN ('aws', 'gcp', 'anthropic', 'openai', 'custom')),
  phase_scope          TEXT NOT NULL CHECK (phase_scope IN ('plan', 'apply')),
  gateway_binding_key  TEXT NOT NULL,                -- Static binding key on terroir-oidc-gateway (e.g. 'OIDC_CORE_NET_PROD_PLAN')
  audience             TEXT NOT NULL,                -- e.g. 'terroir:<org>:<project>:<workspace>:<plan|apply>' (or per-project+phase at >40 ws)
  session_duration_sec INTEGER NOT NULL DEFAULT 3600 CHECK (session_duration_sec BETWEEN 900 AND 3600),
  scope_type           TEXT NOT NULL CHECK (scope_type IN ('org', 'project', 'workspace')),
  scope_id             TEXT,                         -- NULL for 'org', projectId, or workspaceId
  config_json          TEXT NOT NULL,                -- Non-secret target params (roleArn, workloadProviderName, serviceAccountEmail, tokenUrl)
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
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
  managed_by_iac      INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  UNIQUE(org_id, name)
);
CREATE INDEX idx_ws_index_project ON workspaces_index(project_id);
```

---

## 3. Cloudflare Access Edge SSO & Cryptographic Verification

### 3.1 Path-Scoped Cloudflare Access Topology

Stock Terraform CLI (`>1.17`) and GitHub Actions CI runners cannot follow interactive HTML SSO redirects, and **Cloudflare Access does not natively verify GitHub Actions OIDC JWTs**. `terraform/bootstrap` configures **reusable Cloudflare Access policies** via `/access/policies` (never legacy inline `reusable: false` policies) attached to path-scoped Access Applications on `tf.<domain>`:

| Path Pattern on `tf.<domain>` | Access Action | Policy Type & Purpose | Worker-Side Verification |
| :--- | :--- | :--- | :--- |
| `/*` (Web UI, TanStack Start SSR, static assets, `/ws/*`, `/api/internal/*`) | **Allow** | Reusable Org IdP + MFA / Device Posture policy (plus optional **Service Auth** policy for CI hitting internal endpoints via `CF-Access-Client-Id` / `CF-Access-Client-Secret`). | Mandatory cryptographic verification of `Cf-Access-Jwt-Assertion` header against `cdn-cgi/access/certs`. |
| `/oauth/authorize` | **Allow** | Same Reusable Org IdP + MFA policy as Web UI. | Mandatory `Cf-Access-Jwt-Assertion` verification before rendering Wireframe #10 consent or issuing a PKCE auth code. |
| `/.well-known/*` | **Bypass** | Public Terraform CLI service discovery (`/.well-known/terraform.json` only — zero self-hosted OIDC discovery or JWKS endpoints). | Unauthenticated, strictly read-only, edge-cached. |
| `/oauth/token` | **Bypass** | CLI loopback PKCE token exchange cannot send browser Access cookies. | Worker enforces single-use 60s code + constant-time PKCE `S256` verification + `redirect_uri` & `client_id` match. |
| `/api/v1/ci/token-exchange` | **Bypass** *(covered by `/api/*`; optional Access Service Token outer layer)* | GitHub Actions Inbound OIDC token exchange (`actions/terroir-auth` & `actions/terroir-run`). Because Cloudflare Access does not natively verify GitHub OIDC JWTs, Access passes the request through (optionally gated by `CF-Access-Client-Id` / `CF-Access-Client-Secret`). | Worker cryptographically verifies GitHub's RS256 OIDC JWT against `https://token.actions.githubusercontent.com/.well-known/jwks`, matches D1 `github_oidc_trust_rules`, and mints a 15-min `tfc_ci_` token ([Doc 08](./08-github-actions-and-inbound-oidc.md)). |
| `/api/v2/*` | **Bypass** *(covered by `/api/*`)* | Stock `terraform` CLI, `hashicorp/tfe`, and GitHub Actions (`tfc_ci_`) send `Authorization: Bearer <token>`. | Worker validates **either** 6-tier Bearer token (SHA-256 lookup in D1) **or** valid `Cf-Access-Jwt-Assertion` (for browser SPA requests calling `/api/v2/*`). Requests with neither return `401`. |

### 3.2 Mandatory `Cf-Access-Jwt-Assertion` Verification (Why `ctx.access` Is Forbidden)

> **Critical Platform Constraint:** On Workers using **Workers Static Assets** (which `terroir` uses for TanStack Start via `@cloudflare/vite-plugin`), Cloudflare's internal asset router sits in front of the user Worker and **does not propagate `ctx.access`**, leaving `ctx.access === undefined`. Likewise, `ctx.access` is not propagated across Service Bindings or Durable Object RPCs. Therefore, **`terroir` MUST NEVER rely on `ctx.access` for authorization.**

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

## 5. 6-Tier API Token Partitioning & Lifecycle

Every bearer token issued by `terroir` uses a fixed, secret-scanner-friendly prefix that partitions blast radius, routing, and authorization semantics before any database query even runs.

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
| **4. Short-Lived CI OIDC Token** | `tfc_ci_` | `POST /api/v1/ci/token-exchange` (exchanged from verified GitHub Actions RS256 OIDC JWT; see [Doc 08](./08-github-actions-and-inbound-oidc.md)) | `{ ruleId, repo, ref, workflowRef }` | Strictly pinned to the matched `github_oidc_trust_rules` row's `scope_type` (`org` \| `project` \| `workspace`), `scope_id`, and `permissions_preset` (`read` \| `plan` \| `write` \| `admin`). Used by `actions/terroir-auth` & `actions/terroir-run` to call standard `/api/v2/*` endpoints (`configuration-versions`, `runs`, `plans/:id/json-output`). Cannot mint other tokens or escalate outside its trust rule. | Hard short TTL (**15 minutes** max, `<= 900s`); non-renewable (workflow re-exchanges fresh GitHub OIDC JWT if needed); instantly revocable. |
| **5. Ephemeral Run Execution Token** | `tfc_exec_` | Minted internally by `RunDO` / `TerraformRunWorkflow` before starting `RunnerDO` container | `{ runId, workspaceId, phase }` | Strictly pinned to single `(runId, workspaceId, phase)`: authenticates stock `terraform` **`backend "http"`** (`GET`/`POST`/`LOCK`/`UNLOCK` against `WorkspaceDO`, which proxies SSE-C encrypted state to R2 — **zero R2 credentials or `ssecKey` ever enter the container**), downloads config tarball, streams `terraform -json` NDJSON logs to `RunDO`, and reads outputs from explicitly shared `remote_state_consumer_ids` workspaces (`data.tfe_outputs`). **Cannot** mutate workspace settings, RBAC, variables, or other workspaces. | Hard TTL = `phaseTimeout + 300s` (max 2h 5m); explicitly revoked by `RunDO` on phase exit or `force-cancel`. |
| **6. Bootstrap Token** | `tfc_boot_` | Generated once during Day-0 local seed (`terraform/bootstrap` Phase 1) | `bootstrap` | Full initial org/project/workspace/team/OIDC provisioning via `hashicorp/tfe` during Phase 1 → Phase 2 cutover. Blocked from normal runtime workspace applies once cutover completes. | Hard short TTL (2 hours); automatically revoked by `bootstrap` cutover helper upon `platform-bootstrap` state migration. |

### 5.2 Authentication Middleware & Anti-Amplification Rules

1. **Prefix Pre-Filter:** Reject any `Authorization: Bearer <token>` whose prefix is not in `{ tfc_u_, tfc_t_, tfc_o_, tfc_ci_, tfc_exec_, tfc_boot_ }` before touching D1 (`401 Unauthorized`).
2. **Hash Lookup + Constant-Time Verification:**
   - Compute `hash = sha256Hex(rawToken)`.
   - Query D1 (`first-unconstrained` for standard reads; `first-primary` for mutations/critical actions) for `api_tokens WHERE token_hash = ?1`.
   - Perform `crypto.subtle.timingSafeEqual(hexToBytes(hash), hexToBytes(row.token_hash))` as defense-in-depth, then verify `row.revoked_at IS NULL`, `(!row.expires_at || now < row.expires_at)`, and (for `tfc_u_`) `user.disabled_at IS NULL`.
3. **Debounced `last_used_at` Updates:** Terraform CLI polls `/api/v2/runs/:id` dozens of times per minute. To prevent D1 primary write amplification, only issue a background `ctx.waitUntil(...)` `UPDATE api_tokens SET last_used_at = ? WHERE id = ?` if `row.last_used_at` is null or older than **5 minutes**.
4. **Instant Revocation:** `DELETE /api/v2/authentication-tokens/:id` writes `revoked_at = now` on `first-primary`, returns the new `X-Terroir-D1-Bookmark`, emits `token.revoked` to `AuditSinkDO`, and notifies `OrgHubDO` if any active session/WS needs teardown.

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

1. **Ephemeral `exec` & Short-Lived `ci` Token Gates:**
   - If `principal.tier === "exec"`, ignore user/team tiers completely:
     - If `workspaceId === principal.execScope.workspaceId`, grant ONLY phase-appropriate execution actions (`plan`: `backend "http"` `GET` + config read + `RunDO` `terraform -json` streaming + plan upload; `apply`: `backend "http"` `GET`/`POST`/`LOCK`/`UNLOCK` against `WorkspaceDO` + saved-plan read + `RunDO` streaming). Containers never receive R2 credentials or `STATE_SSE_KEY_*`.
     - If `workspaceId ∈ principal.execScope.allowedOutputWorkspaceIds`, grant ONLY `read_state_outputs: true`.
     - Deny everything else.
   - If `principal.tier === "ci"` (`tfc_ci_` minted via Inbound GitHub Actions OIDC; see [Doc 08](./08-github-actions-and-inbound-oidc.md)), ignore user/team tiers completely:
     - Verify target `(projectId, workspaceId)` falls strictly within `principal.ciScope` (`scopeType === "workspace"` matching `workspaceId`, `scopeType === "project"` matching `projectId`, or `scopeType === "org"`).
     - Map `principal.ciScope.preset` (`read` | `plan` | `write` | `admin`) directly to the matching workspace permission bitmap, denying any capability outside that preset (and unconditionally blocking token minting or RBAC mutation unless explicitly permitted by rule).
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

## 7. Inbound GitHub OIDC & Managed Outbound OIDC Gateway (`apps/oidc-gateway` + `packages/oidc`)

`terroir` uses OIDC cleanly in **both directions** with **zero self-hosted OIDC signing keys**:
- **Inbound CI Federation (GitHub Actions → `terroir`):** Covered in full in **[08-github-actions-and-inbound-oidc.md](./08-github-actions-and-inbound-oidc.md)**. `POST /api/v1/ci/token-exchange` verifies GitHub Actions RS256 OIDC JWTs against `https://token.actions.githubusercontent.com/.well-known/jwks`, evaluates D1 `github_oidc_trust_rules`, and mints 15-minute `tfc_ci_` Bearer tokens (eliminating GitHub App private keys and inbound webhooks in v1.0).
- **Outbound Workload Identity (`terroir` → Cloud Providers):** Defer **100% of outbound OIDC cryptographic authority** to **Cloudflare's Managed OIDC Issuer** (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`, and `/federated` for built-in `federated_credentials` bindings) via a **dedicated, isolated gateway Worker (`apps/oidc-gateway` / `terroir-oidc-gateway`)**.

> **Zero Self-Hosted Signing Keys or JWKS Invariant:** `terroir` does **NOT** host `/.well-known/openid-configuration`, does **NOT** host `/.well-known/jwks.json`, stores **zero** RSA signing keys in D1 (`oidc_signing_keys` is removed), and **never** self-mints `TFC_WORKLOAD_IDENTITY_TOKEN` JWTs. (`/.well-known/terraform.json` remains solely for Terraform CLI service discovery.) Cloudflare manages OIDC signing keys, JWKS distribution, and automated key rotation natively.

### 7.1 Dedicated Isolated Gateway Worker (`terroir-oidc-gateway`)

Following Cloudflare's official [Custom Provider Gateway pattern](https://developers.cloudflare.com/workers/configuration/federated-credentials/custom-provider-gateways/), outbound OIDC bindings are strictly isolated into a separate Worker:

1. **Zero Public Exposure (`workersDev: false`):** `apps/oidc-gateway/cloudflare.config.ts` sets `workersDev: false` and configures **zero public routes or custom domains**. It is reachable **ONLY** via a private Workers RPC Service Binding (`env.OIDC_GATEWAY`) from `apps/control-plane`.
2. **Privilege Isolation (`terroir-control-plane` Holds Zero `oidc_tokens`):** The main `terroir-control-plane` Worker (which handles public HTTP requests, TanStack Start assets, WebSockets, and user inputs) declares **zero** `oidc_tokens` bindings. Every outbound credential exchange must pass through `env.OIDC_GATEWAY.mintRunCredentials(...)` with explicit `(bindingKey, provider, roleArn, runId, phase, durationSeconds)` arguments validated against the active run's scope.
3. **Scoped Static `oidc_tokens` Audiences & Provider Limit Scaling:**
   - Each workspace + phase declares two static `bindings.oidcToken` entries on `terroir-oidc-gateway`:
     - Plan binding: `audience: "terroir:<org>:<project>:<workspace>:plan"`
     - Apply binding: `audience: "terroir:<org>:<project>:<workspace>:apply"`
   - **Cloud Provider Audience Limits (Scaling Rule at >40 Workspaces):** AWS IAM allows up to **100 `client_id_list` audiences per OIDC provider** (50 workspaces × 2 phases), and GCP Workload Identity Federation allows up to **50 `allowed_audiences` per provider** (25 workspaces × 2 phases). Organizations exceeding **40 workspaces** (or >20 GCP workspaces) switch declaratively in `bootstrap` Terraform to **per-project + phase** audiences (`terroir:<org>:<project>:<plan|apply>`), preserving strict project & plan-vs-apply isolation while staying comfortably below both cloud limits!
   - **Declarative Provisioning:** `infra/bootstrap` manages `terroir-oidc-gateway`'s static `oidc_tokens` bindings alongside the AWS/GCP trust policies in a single unified Terraform apply (see [07-bootstrap-and-terraform-module.md](./07-bootstrap-and-terraform-module.md)).
   - **Dev Isolation Guarantee:** Local live OIDC runs use `dev: { remote: true }`, which causes Cloudflare to sign JWTs with `sub: worker:<GATEWAY_WORKER_ID>:dev` — strictly rejected by production AWS/GCP trust policies pinning `worker:<GATEWAY_WORKER_ID>`.

### 7.2 Gateway-Side STS Token Exchange & Loopback Refresh (Solves 5-Min JWT TTL & Never Leaks Raw JWTs)

Cloudflare Managed OIDC JWTs have a fixed **5-minute lifetime (`exp = iat + 300`)**, which is far shorter than long-running Terraform applies (30–120+ minutes) — AND handing raw OIDC JWTs directly to untrusted Terraform `local-exec` / external data sources inside a container creates token-exfiltration risk. **Gateway-Side STS Token Exchange** solves both problems simultaneously:

```mermaid
sequenceDiagram
    participant Runner as RunnerDO / Container<br/>(stock terraform + tfc_exec_)
    participant CP as terroir-control-plane<br/>(/internal/tf-credentials/v1/*)
    participant GW as terroir-oidc-gateway<br/>(workersDev: false · Private RPC)
    participant CF as Cloudflare Managed OIDC<br/>(oidc.cloudflare.com/accounts/<ID>)
    participant STS as AWS STS / GCP STS+IAM /<br/>RFC 8693 Provider

    Runner->>CP: Start phase OR SDK refresh request (Bearer tfc_exec_)
    CP->>CP: Verify tfc_exec_ matches active (runId, workspaceId, phase)<br/>Resolve allowed gateway_binding_key & roleArn from D1
    CP->>GW: RPC env.OIDC_GATEWAY.mintRunCredentials({ bindingKey, provider, roleArn, runId, phase, durationSeconds })
    GW->>CF: await env[bindingKey].getToken() [5-min RS256 JWT]
    CF-->>GW: Signed JWT (iss=oidc.cloudflare.com/accounts/<ID>, sub=worker:<GW_ID>, aud=terroir:...)
    GW->>STS: Exchange JWT (AWS AssumeRoleWithWebIdentity / GCP v1/token -> generateAccessToken / RFC 8693)
    STS-->>GW: Short-lived cloud session credentials (15–60 min)
    GW-->>CP: Return ONLY short-lived cloud session credentials (raw OIDC JWT discarded!)
    CP-->>Runner: Return AWS ECS cred JSON / GCP executable cred JSON
```

```typescript
// apps/oidc-gateway/src/index.ts (Workers RPC Entrypoint Contract)
import { WorkerEntrypoint } from "cloudflare:workers";

export interface MintRunCredentialsRequest {
  readonly bindingKey: string;            // e.g. "OIDC_CORE_NET_PROD_APPLY"
  readonly provider: "aws" | "gcp" | "anthropic" | "openai" | "custom";
  readonly runId: string;                 // Used for RoleSessionName = `terroir-${runId}`
  readonly phase: "plan" | "apply";
  readonly durationSeconds: number;       // 900..3600 (15–60 min)
  readonly target: {
    readonly roleArn?: string;                  // AWS STS AssumeRoleWithWebIdentity
    readonly region?: string;                   // AWS STS regional endpoint
    readonly workloadProviderName?: string;     // GCP STS v1/token audience
    readonly serviceAccountEmail?: string;      // GCP IAM generateAccessToken
    readonly tokenEndpointUrl?: string;         // Custom RFC 8693 OAuth2 token exchange
    readonly scopes?: readonly string[];
  };
}

export type MintedCloudCredentials =
  | {
      readonly provider: "aws";
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken: string;
      readonly expiration: string; // ISO-8601 UTC
    }
  | {
      readonly provider: "gcp" | "anthropic" | "openai" | "custom";
      readonly accessToken: string;
      readonly tokenType: "Bearer";
      readonly expiration: string; // ISO-8601 UTC
    };

export class OidcGateway extends WorkerEntrypoint<GatewayEnv> {
  async mintRunCredentials(req: MintRunCredentialsRequest): Promise<MintedCloudCredentials> {
    const tokenBinding = this.env[req.bindingKey];
    if (!tokenBinding || typeof tokenBinding.getToken !== "function") {
      throw new Error(`Unknown OIDC gateway binding: ${req.bindingKey}`);
    }
    // 1. Obtain 5-minute Cloudflare Managed OIDC JWT inside the isolated gateway
    const rawJwt = await tokenBinding.getToken();

    // 2. Immediately exchange with target cloud STS / RFC 8693 endpoint; rawJwt NEVER leaves this Worker!
    return exchangeCloudflareOidcJwt(rawJwt, req);
  }
}
```

- **Arbitrarily Long Applies Auto-Refresh Seamlessly:** Even for a 90-minute `terraform apply`, AWS SDK (`AWS_CONTAINER_CREDENTIALS_FULL_URI` + `AWS_CONTAINER_AUTHORIZATION_TOKEN=Bearer <tfc_exec_>`) and GCP SDK (`GOOGLE_APPLICATION_CREDENTIALS` executable source calling `/internal/tf-credentials/v1/...` with `Bearer <tfc_exec_>`) automatically refresh credentials before expiry. On each refresh, `terroir-control-plane` verifies `<tfc_exec_>` is still active for `(runId, workspaceId, phase)` and calls `env.OIDC_GATEWAY.mintRunCredentials(...)` to mint a fresh 5-minute Cloudflare OIDC JWT and immediately exchange it for fresh 15–60 minute cloud credentials.
- **Raw OIDC JWT Isolation:** **The raw Cloudflare OIDC JWT NEVER leaves `terroir-oidc-gateway` and NEVER enters `RunnerDO`'s container microVM.**

### 7.3 Extensible Outbound OIDC Provider Templates (`packages/oidc/src/provider-templates.ts`)

Every template compiles into gateway-side STS/OAuth2 exchanges plus container loopback refresh wiring delivered **strictly over the private DO-to-Container loopback `/execute` body** (never Dockerfile `ENV` or class-level `envVars`):

| Template (`template_type`) | Gateway Exchange Mechanism | Container Injection (Zero Raw OIDC JWTs) | Cloud Trust Policy Invariant |
| :--- | :--- | :--- | :--- |
| **`aws`** (AWS STS) | `AssumeRoleWithWebIdentity` (`RoleSessionName = "terroir-${runId}"`, `DurationSeconds = 900..3600`, regional STS endpoint). | `AWS_CONTAINER_CREDENTIALS_FULL_URI=https://tf.<org>.internal/internal/tf-credentials/v1/workspaces/<wsId>/runs/<runId>/aws`, `AWS_CONTAINER_AUTHORIZATION_TOKEN=Bearer <tfc_exec_>` (plus optional initial STS creds). | AWS IAM `aws_iam_openid_connect_provider` trusts `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`. Split `plan` / `apply` role trust policies enforce **BOTH** `StringEquals` on `:sub == "worker:<GATEWAY_WORKER_ID>"` **AND** `StringEquals` on `:aud == "terroir:<org>:<project>:<workspace>:<plan\|apply>"` (or per-project+phase). |
| **`gcp`** (GCP Workload Identity Federation) | Two-step exchange: (1) GCP STS `https://sts.googleapis.com/v1/token` (`urn:ietf:params:oauth:grant-type:token-exchange`, subject token = 5-min CF OIDC JWT), then (2) IAM Credentials API `projects/-/serviceAccounts/<email>:generateAccessToken` (60-min access token). | `GOOGLE_APPLICATION_CREDENTIALS=/dev/shm/tfc_gcp_creds_<tag>.json` (mode `0600` GCP `executable` credential source invoking `/internal/tf-credentials/v1/workspaces/<wsId>/runs/<runId>/gcp` with `Bearer <tfc_exec_>`). | GCP WIF provider sets `issuer_uri = "https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>"`, `allowed_audiences = [...]` (<=50), `attribute_condition = "assertion.sub == 'worker:<GATEWAY_WORKER_ID>'"`, and split `plan`/`apply` Service Accounts bind exact `assertion.aud`. |
| **`anthropic`** | Built-in `bindings.federatedCredential({ provider: "anthropic", ... })` inside `terroir-oidc-gateway` (using Cloudflare's `/federated` issuer) OR gateway-side RFC 8693 exchange. | Short-lived exchanged access token / loopback refresh endpoint strictly in `terraform` child process env. | Anthropic OIDC federation rule pinned to Cloudflare's managed issuer + gateway Worker identity. |
| **`openai`** | Built-in `bindings.federatedCredential({ provider: "openai", ... })` inside `terroir-oidc-gateway` OR gateway-side RFC 8693 exchange. | Short-lived exchanged access token / loopback refresh endpoint strictly in `terraform` child process env. | OpenAI workload identity rule pinned to Cloudflare's managed issuer + gateway Worker identity. |
| **`custom`** (RFC 8693) | Standard OAuth 2.0 Token Exchange (`RFC 8693`, `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token_type=urn:ietf:params:oauth:token-type:jwt`) against configured `tokenEndpointUrl`. | Short-lived exchanged token (configured env var name) + optional `/internal/tf-credentials/v1/...` loopback refresh URI. | Custom IdP verifies `iss == https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`, `sub == worker:<GATEWAY_WORKER_ID>`, and exact `aud`. |

**Security Guardrails on Templates:**
- Every exchanged cloud credential (`accessKeyId`, `secretAccessKey`, `sessionToken`, `accessToken`) is registered in the `RunnerDO` dual-layer log scrubber before any log chunk reaches `RunDO` or R2.
- The control plane's `/internal/tf-credentials/v1/...` refresh handler strictly verifies `<tfc_exec_>` matches an active, non-canceled `(runId, workspaceId, phase)` and ONLY permits the `gateway_binding_key` and `roleArn` / `serviceAccountEmail` bound to that exact workspace + phase (`plan` tokens can NEVER request `apply` bindings or `apply` roles!).
- In the Web UI, the Organization `OIDC` settings page stays focused strictly on **the Managed OIDC Issuer URL (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`) and provider configurations** (no self-hosted JWKS, mint-rate, key-custody, or rotation telemetry clutter).

### 7.4 Optional Direct `federatedCredential` Bindings (Inside `terroir-oidc-gateway`)

Where Cloudflare provides built-in `bindings.federatedCredential` integrations (e.g., Anthropic, OpenAI, or direct AWS/GCP KMS calls using Cloudflare's `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>/federated` issuer), declare them **inside `apps/oidc-gateway/cloudflare.config.ts`** alongside `bindings.oidcToken` and expose them only through narrow RPC methods on `env.OIDC_GATEWAY` — keeping `terroir-control-plane` completely free of ambient OIDC bindings:

```typescript
// apps/oidc-gateway/cloudflare.config.ts (optional built-in federatedCredential bindings)
env: {
  // Optional: Control-plane Anthropic/OpenAI calls via Cloudflare's `/federated` issuer
  FED_ANTHROPIC_OPS: bindings.federatedCredential({
    provider: "anthropic",
    organizationId: process.env.ANTHROPIC_ORG_ID!,
    federationRuleId: process.env.ANTHROPIC_FEDERATION_RULE_ID!,
    dev: { remote: true },
  }),
  // Optional: AWS KMS envelope backing without static cloud keys
  FED_CONTROL_PLANE_AWS_KMS: bindings.federatedCredential({
    provider: "aws",
    roleArn: process.env.CF_CP_AWS_KMS_ROLE_ARN!,
    region: "us-east-1",
    dev: { remote: true },
  }),
}
```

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
  | "oidc.provider_changed" | "oidc.credentials_exchanged" | "oidc.credentials_refreshed"
  | "kek.rotation_started" | "kek.rotation_completed" // Reserved for Post-1.0 (v1.1) KeyRotationWorkflow
  | "ci.oidc_exchange_succeeded" | "ci.oidc_exchange_denied" | "ci.oidc_rule_changed"
  | "bootstrap.cutover_completed";

export interface AuditEvent {
  event_id: string;                 // ULID (time-ordered, globally unique)
  ts: string;                       // ISO-8601 UTC millisecond precision
  org_id: string;
  actor: {
    type: "user" | "team_token" | "org_token" | "ci_token" | "exec_token" | "boot_token" | "system";
    id: string;                     // userId, teamId, ruleId, runId, or 'system'
    email?: string;
    token_id?: string;
    token_tier?: "user" | "team" | "org" | "ci" | "exec" | "boot";
    ip?: string;
    cf_ray?: string;
  };
  action: AuditAction;
  target: {
    type: "org" | "project" | "workspace" | "run" | "state_version" | "variable" | "varset" | "team" | "user" | "token" | "oidc" | "oidc_trust_rule" | "kek";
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
| **Stale D1 Read Replica Accepting Revoked Token or Demoted User** | High | Token revocation, user disabling, and RBAC changes write with `first-primary` and propagate `X-Terroir-D1-Bookmark`. Critical mutating gates (`apply`, `force-unlock`, `rollback`, `oauth/token`) always open `first-primary` sessions. `OrgHubDO` pushes immediate WebSocket revocation tombstones and closes active `RunDO` log sockets. |
| **PKCE Authorization Code Interception / Open Redirect on `terraform login`** | High | `/oauth/authorize` strictly pins `redirect_uri` to `http://(127.0.0.1\|localhost):(10000..10010)/...`, enforces `S256` only, binds CSRF consent form to Access identity, expires codes in 60s, and consumes codes atomically (`DELETE ... RETURNING`) on `first-primary` with constant-time `timingSafeEqual` S256 verification. |
| **Cross-Workspace Ciphertext Transplant (D1/DO Tampering) & R2 Blob Encryption** | High | **Unified Hybrid PQ Wrapping (`X-Wing`: `ML-KEM-768 + X25519` → `AES-256-GCM`) under single active `PQ_KEK_PRIV_V1` (v1.1 rotation-ready via `pq_kek_id`):** (1) Small structured secrets in D1/DO SQLite (sensitive variables) use AES-256-GCM envelope encryption with immutable context bound into WebCrypto AAD (`var:<wsId>:<varId>`, `varset-var:<varsetId>:<varId>`), so transplanting ciphertext across workspaces fails GCM authentication. (Zero self-hosted OIDC RSA signing keys exist in D1 or Secrets Store.) (2) Raw `.tfstate` JSON and plan blobs in R2 use **per-object R2 Native SSE-C (`ssecKey`)** wrapped under `PQ_KEK_PUB_V1` — zero custom binary formats, and containers never hold R2 credentials or `ssecKey`. |
| **Plan-to-Apply OIDC Privilege Escalation & Raw JWT Exfiltration** | Critical | `terroir-control-plane` holds zero `oidc_tokens` bindings. The isolated `terroir-oidc-gateway` Worker (`workersDev: false`, private RPC only) declares separate static `plan` and `apply` audiences (`terroir:<org>:<project>:<workspace>:<plan\|apply>`), exchanges the 5-min Cloudflare Managed OIDC JWT gateway-side at AWS/GCP STS or RFC 8693, and returns **only** short-lived session credentials (`plan` `tfc_exec_` tokens cannot request `apply` bindings/roles). Cloud IAM trust policies enforce **BOTH** `sub == worker:<GATEWAY_WORKER_ID>` **AND** exact `aud`, and raw Cloudflare OIDC JWTs never enter runner containers. |
| **Secret Leakage in Logs, APIs, or Container Reuse** | Critical | Sensitive variables are write-only (`value: null` on read); short-lived STS session credentials, loopback refresh URIs, and sensitive vars are delivered strictly via private loopback `/execute` body (never Dockerfile/envVars), raw Cloudflare OIDC JWTs never leave `terroir-oidc-gateway`, credential helpers live in `/dev/shm` mode `0600`, all secrets/STS tokens are scrubbed from log streams before `RunDO`, and microVMs are hard-destroyed in `finally`. |
| **D1 10 GB Exhaustion / Audit Log Tampering** | High | Unbounded audit logs are strictly banned from D1. `AuditSinkDO` flushes immutable write-once `.jsonl.gz` objects (`onlyIf: { etagDoesNotMatch: "*" }`) to R2 with SHA-256 manifests and bucket retention policies. |
| **GitHub Actions OIDC JWT Forgery / Claim Spoofing** | High | `POST /api/v1/ci/token-exchange` verifies RS256 signatures against `https://token.actions.githubusercontent.com/.well-known/jwks` (strict `iss`, `aud`, `exp`/`nbf`, `alg === "RS256"`), matches exact D1 `github_oidc_trust_rules` (repo, ref, optional environment & `job_workflow_ref`), caps minted `tfc_ci_` tokens to 15 minutes (`<= 900s`) and rule-scoped RBAC, audits every allow/deny to `AuditSinkDO`, and supports an optional Cloudflare Access Service Token outer layer ([Doc 08](./08-github-actions-and-inbound-oidc.md)). |
| **Total Control-Plane / Access Lockout (Admin Self-Lockout)** | High | Raw `.tfstate` JSON for `platform-bootstrap` always resides in R2 encrypted natively via per-object R2 SSE-C wrapped under `PQ_KEK_PRIV_V1`. Strictly as an **operator CLI / runbook procedure** (never exposed in the Web UI), an operator with the offline escrowed X-Wing seed decapsulates the state's `ssecKey` and pulls raw state directly using standard `aws s3api get-object --sse-customer-algorithm AES256 --sse-customer-key ...` or runs stock local `terraform` with `backend "s3" { sse_customer_key = ... }` (see `06-frontend-sync-bootstrap-and-testing.md` §3.4). |

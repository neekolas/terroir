# 08 — GitHub Actions Integration & Inbound OIDC Token Exchange

**Document:** `docs/architecture/08-github-actions-and-inbound-oidc.md`  
**Status:** Engineering Design (v1.0 Implementation-Ready)  
**Last Updated:** December 17, 2026  
**Cross-References:** [Architecture Overview](./README.md) · [01 Monorepo & Boundaries](./01-monorepo-and-boundaries.md) · [02 Actor State & Hybrid PQ Crypto](./02-actor-state-and-crypto.md) · [03 TFC API Protocol](./03-tfc-api-and-webhooks.md) · [04 Workflows & Runners](./04-workflows-runners-and-streaming.md) · [05 Auth, RBAC & OIDC](./05-auth-rbac-and-oidc.md) · [07 Bootstrap & Terraform Module](./07-bootstrap-and-terraform-module.md)

---

## 1. Architectural Rationale: Why GitHub Actions + Inbound OIDC Replaces GitHub App & Webhooks in v1.0

In early `terroir` drafts (see [Doc 03 §6](./03-tfc-api-and-webhooks.md#6-github-inbound-webhook-engine-webhooksgithub---repodo)), GitOps automation relied on a control-plane-hosted **GitHub App + `/webhooks/github` + `RepoDO`** architecture: `terroir` held GitHub App private keys / OAuth tokens, parsed inbound webhooks, fetched changed-file diffs over the GitHub REST API, downloaded repository tarballs into R2, and posted commit statuses and PR comments back to GitHub.

For **v1.0**, we replace the GitHub App / webhook model with **GitHub Actions + Inbound GitHub OIDC Token Exchange** backed by two composable first-party TypeScript Actions (`actions/terroir-auth` and `actions/terroir-run`).

### 1.1 Concrete Engineering Benefits

| Dimension | Legacy GitHub App + `/webhooks/github` + `RepoDO` | **v1.0 GitHub Actions + Inbound OIDC (Selected)** |
| :--- | :--- | :--- |
| **Control-Plane Surface & Secrets** | Requires storing GitHub App RSA private keys, installation tokens, webhook HMAC secrets, `/webhooks/github` ingress, `RepoDO` SQLite actor, and a GitHub REST API client inside the Cloudflare Worker. | **Zero GitHub credentials stored in `terroir`.** Eliminates `/webhooks/github`, `RepoDO`, `oauth_clients`/`oauth_tokens` GitHub secrets, and all outbound GitHub REST clients from the Control Plane Worker (reducing Noun DOs from 8 to **7**). |
| **CI Sequencing & Quality Gates** | Plans fire immediately on `push`/`pull_request` in parallel with CI, burning Container compute on broken formatting, lint errors, or failing unit tests. | **Full CI sequencing:** Teams run `oxlint`, `terraform fmt -check`, `tflint`, security scanners, and application builds *before* invoking `terroir-run`. |
| **Monorepo Path Filtering** | Control plane must re-implement GitHub's diff pagination, compare APIs, and `trigger_patterns` matching per repo. | **Native GitHub `on.pull_request.paths` / `dorny/paths-filter` + matrix jobs** handle arbitrary monorepo fan-out directly in GitHub Actions. |
| **Approvals & Protected Environments** | Only `terroir`'s own approval UI. | **Dual-choice approvals:** Use native **GitHub Environments** (required reviewers, wait timers, branch restrictions) with `auto-approve: true`, **OR** pause at `terroir`'s built-in Web UI Approval Gate (`step.waitForEvent("run_decision")`) with `auto-approve: false`. |
| **Authentication Hygiene** | Static `TFE_TOKEN` secrets in GitHub Actions OR long-lived GitHub App private keys in `terroir`. | **Keyless short-lived OIDC:** GitHub Actions mints a 5-minute RS256 OIDC JWT; `terroir` exchanges it for a scoped, 15-minute `tfc_ci_` Bearer token bound to exact repo/workflow/ref/environment rules. |
| **PR Comments & Check Runs** | Control plane needs `pull-requests: write` & `checks: write` App permissions across all repos and complex status-dedup tables. | Action uses the job's built-in ephemeral **`GITHUB_TOKEN`** (`pull-requests: write`, `checks: write`) scoped automatically to the single triggering repository. |
| **API Compatibility** | Required custom VCS ingress plumbing alongside TFC endpoints. | `terroir-run` drives **100% standard `/api/v2/*` TFC endpoints** (config versions, runs, `log-read-url`, plan JSON, outputs), dogfooding our public TFC API on every PR and deploy. |

### 1.2 Cloudflare Access Edge Nuance (Why the Worker Verifies GitHub OIDC Directly)

> **Important Platform Constraint:** Cloudflare Access does **not** natively validate GitHub Actions OIDC JWTs (`https://token.actions.githubusercontent.com`) as a machine-to-machine identity provider. Cloudflare Access only evaluates interactive human IdPs (Okta, Google Workspace, Entra ID, GitHub OAuth for humans) and Cloudflare-issued **Service Tokens** (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) or mTLS certificates.

Therefore, our edge authentication topology handles CI OIDC cleanly in two layers:

| Route Prefix | Cloudflare Access Policy | Worker Verification |
| :--- | :--- | :--- |
| `/*`, `/oauth/authorize` | **Allow** (Org IdP + MFA) | Mandatory RS256 verification of `Cf-Access-Jwt-Assertion` (Doc 05 §3.2). |
| `/.well-known/*`, `/oauth/token`, `/signed/*` | **Bypass** | Public discovery / PKCE S256 / path-embedded HMAC-SHA256. |
| `/api/v2/*` | **Bypass** *(or optional Service Auth)* | 6-tier Bearer token (`tfc_u_`, `tfc_t_`, `tfc_o_`, `tfc_ci_`, `tfc_exec_`, `tfc_boot_`) or `Cf-Access-Jwt-Assertion`. |
| **`/api/v1/ci/token-exchange`** | **Bypass** *(default)* **OR** optional **Service Auth** | **Control Plane Worker verifies GitHub's RS256 OIDC JWT directly** against `https://token.actions.githubusercontent.com/.well-known/jwks` (`packages/oidc`), evaluates `github_oidc_trust_rules`, and issues a short-lived `tfc_ci_` Bearer token. |

**Optional Defense-in-Depth (Cloudflare Access Service Token):** Organizations that prohibit *any* unauthenticated edge reachability to `/api/v1/ci/token-exchange` can place a **Cloudflare Access `Service Auth` policy** on `/api/v1/ci/token-exchange` (and optionally `/api/v2/*`) and pass `cf-access-client-id` / `cf-access-client-secret` to `terroir-auth` / `terroir-run`. In that mode:
1. Cloudflare Access enforces the outer Zero Trust perimeter check at the edge (blocking unauthenticated internet traffic before the Worker runs).
2. The Worker **still** cryptographically verifies the GitHub OIDC JWT and enforces per-repo/per-workflow/per-environment least-privilege rules — the Access Service Token grants **zero** `terroir` RBAC privileges on its own.

### 1.3 Scheduled Drift Detection Continuity (Zero GitHub Credentials Required)

Retiring the GitHub App raises a natural question: *How does `DriftCheckWorkflow` ([Doc 04 §6](./04-workflows-runners-and-streaming.md#6-driftworkflow--scheduled-runs)) continue running scheduled `terraform plan -refresh-only` checks without GitHub credentials to clone repos?*

**Answer:** `DriftCheckWorkflow` already has everything it needs inside **`ARTIFACTS_BUCKET` (R2)**:
1. Every non-speculative run triggered by `terroir-run` (or stock `terraform apply` via `cloud {}`) uploads a deterministic `.tar.gz` **Configuration Version (`cv-*`)** encrypted with per-object native R2 SSE-C into `ARTIFACTS_BUCKET`.
2. When an apply succeeds (or a non-speculative configuration version is marked `current` on `WorkspaceDO`), `WorkspaceDO` records **`latest_committed_cv_id`** and marks that R2 tarball **pinned** (exempt from the 30-day `artifacts/` lifecycle expiration rule via a dedicated `committed-configs/<workspaceId>/<cvId>.tar.gz` prefix or updated pointer).
3. On its cron schedule (`DriftSchedulerWorkflow` -> `DriftCheckWorkflow`), `terroir` launches an ephemeral `RunnerDO("drift:<runId>")` using the workspace's **`latest_committed_cv_id`** tarball from R2 and executes **`terraform plan -refresh-only -json`** against the live cloud APIs (authenticated via `terroir`'s outbound TFC OIDC issuer!) and current state in `STATE_BUCKET`.
4. **Result:** Scheduled drift detection checks **real cloud infrastructure drift against the exact Terraform configuration that was last applied**, with **zero GitHub App keys, zero outbound Git clones, and zero GitHub API rate-limit dependencies**.

### 1.4 `hashicorp/tfe` Non-VCS Backend Contract (API/CLI-Driven Workspaces)

With GitHub Actions + Inbound OIDC replacing the legacy GitHub App model in v1.0, **`terroir` v1.0 operates strictly as an API/CLI-driven Terraform Cloud backend**:

- **No `vcs_repo {}` Block in `tfe_workspace`:** Workspaces are provisioned cleanly via `tfe_workspace` without a `vcs_repo {}` block (and driven by GitHub Actions using `terroir-run` / `terroir-auth` or directly via `terraform` CLI `cloud {}`).
- **Explicit `422 Unprocessable Entity` on `vcs-repo`:** Any `POST /api/v2/organizations/:org/workspaces`, `PATCH /api/v2/workspaces/:id`, or `PATCH /api/v2/organizations/:org/workspaces/:name` request that passes a **non-null** `data.attributes.vcs-repo` object MUST be rejected cleanly with HTTP **`422 Unprocessable Entity`** (`Content-Type: application/vnd.api+json`):
  ```json
  {
    "errors": [
      {
        "status": "422",
        "title": "unprocessable entity",
        "detail": "VCS-backed workspaces (vcs-repo) are not supported in terroir v1.0. Create an API-driven workspace without vcs-repo and configure GitHub Actions OIDC trust rules instead.",
        "source": {
          "pointer": "/data/attributes/vcs-repo"
        }
      }
    ]
  }
  ```
  *(Omitting `vcs-repo` or passing `vcs-repo: null` succeeds cleanly so standard `hashicorp/tfe` `tfe_workspace` plans and `omitempty` PATCHes work with zero friction.)*
- **Entitlement & Resource Surface Alignment:**
  - `GET /api/v2/organizations/:org/entitlement-set` advertises `"vcs-integrations": false`.
  - `tfe_oauth_client` (`/api/v2/organizations/:org/oauth-clients`, `/api/v2/oauth-tokens/*`) is **deferred post-1.0** (returning `501 Not Implemented` / `422` if called directly in v1.0).

---

## 2. Inbound GitHub OIDC Token Exchange Protocol

### 2.1 End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant GHA as GitHub Actions Job<br/>(terroir-auth / terroir-run)
    participant GHIDC as GitHub OIDC Issuer<br/>(token.actions.githubusercontent.com)
    participant API as Control Plane Worker<br/>(POST /api/v1/ci/token-exchange)
    participant D1R as D1 Read Replica<br/>(first-unconstrained)
    participant D1P as D1 Primary<br/>(first-primary)
    participant AUD as AuditSinkDO -> R2

    GHA->>GHIDC: GET $ACTIONS_ID_TOKEN_REQUEST_URL?audience=https://tf.acme.internal<br/>(Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    GHIDC-->>GHA: Signed RS256 OIDC JWT (5-min TTL, iss, aud, sub, repository, job_workflow_ref, ref, environment, jti)

    GHA->>API: POST /api/v1/ci/token-exchange<br/>{ jwt, workspace?, project?, permission?, ttl_seconds? }
    API->>API: Parse JWT header (alg === RS256, kid)
    alt JWKS cache miss on kid (rate-limited 1 refresh / 30s)
        API->>GHIDC: GET /.well-known/jwks
        GHIDC-->>API: RSA Public JWKS (cached in isolate + caches.default)
    end
    API->>API: WebCrypto RS256 verify + iss/aud/exp/nbf (<=30s skew) checks

    API->>D1R: env.DB.withSession("first-unconstrained")<br/>SELECT * FROM github_oidc_trust_rules WHERE enabled = 1<br/>+ resolve target workspace/project IDs
    D1R-->>API: Candidate trust rules + directory IDs

    API->>API: packages/oidc: Deterministic Claim Matcher<br/>(repository, job_workflow_ref, ref, environment, event_name, fork/PR guards)<br/>Compute least-privilege ceiling (read | plan | apply) & TTL

    alt No matching rule OR ceiling denied
        API--)AUD: Async AuditEvent (ci.oidc_exchange_denied, jti, repo, actor, reason)
        API-->>GHA: 403 Forbidden (JSON:API / structured error, never leaks rules)
    else Rule matched
        API->>D1P: env.DB.withSession("first-primary")<br/>1. INSERT INTO ci_oidc_jti_replay (jti, expires_at) [reject 409 if duplicate]<br/>2. INSERT INTO api_tokens (tier='ci', prefix='tfc_ci_', token_hash, ci_scope_json, actor_metadata_json, expires_at)
        D1P-->>API: Committed + session.getBookmark()
        API--)AUD: Async AuditEvent (ci.oidc_exchange_succeeded, token_id, trust_rule_id, github_actor, github_repo, github_sha, github_run_id, jti)
        API-->>GHA: 200 OK + X-Terroir-D1-Bookmark<br/>{ token: "tfc_ci_...", token_id, expires_at, granted_permission, scope }
    end
```

### 2.2 HTTP Endpoint Contract (`POST /api/v1/ci/token-exchange`)

- **Content-Type:** `application/json` (max body size `16 KiB`; reject larger payloads with `413 Payload Too Large`).
- **Response Headers:** `Cache-Control: no-store`, `Pragma: no-cache`, `X-Terroir-D1-Bookmark: <bookmark>`.

**Request Body:**
```json
{
  "jwt": "eyJhbGciOiJSUzI1NiIsImtpZCI6Ij...",
  "organization": "acme",
  "workspace": "prod-us-east-1",
  "permission": "plan",
  "ttl_seconds": 900
}
```
- `jwt` *(required)*: Raw GitHub Actions OIDC JWT requested with `audience = "https://<terroir-hostname>"`.
- `organization` *(optional)*: Must match our single configured organization if supplied (`403` on mismatch).
- `workspace` *(optional)*: Target workspace name. When provided, narrows the minted `tfc_ci_` token strictly to that single workspace (`ws-*`), even if the matched trust rule spans an entire project!
- `permission` *(optional, `'read' | 'plan' | 'apply'`)*: Requested privilege level. Always clamped to `min(requested, rule.max_permission)` (least-privilege down-scoping — e.g., a workflow with an `'apply'` rule can request `'plan'` during dry-run checks).
- `ttl_seconds` *(optional, integer `60..3600`)*: Requested lifetime. Clamped to `min(requested, rule.token_ttl_seconds, 3600)`.

**Success Response (`200 OK`):**
```json
{
  "token": "tfc_ci_01JFK9X2M4Z7Q8R9S0T1V2W3X4.<43-char-base64url-secret>",
  "token_id": "at-01JFK9X2M4Z7Q8R9S0T1V2W3X4",
  "token_type": "bearer",
  "expires_at": "2026-12-17T02:15:00.000Z",
  "ttl_seconds": 900,
  "trust_rule_id": "ghoidc-01JFK8...",
  "granted_permission": "plan",
  "scope": {
    "organization": "acme",
    "project_id": "prj-01J...",
    "workspace_id": "ws-01J..."
  }
}
```

**Error Status Matrix:**

| HTTP Status | Error Code | Condition |
| :--- | :--- | :--- |
| `400 Bad Request` | `invalid_request` | Malformed JSON, missing `jwt`, invalid `permission` enum, or `ttl_seconds < 60`. |
| `401 Unauthorized` | `invalid_oidc_token` | Non-RS256 `alg`, missing `kid`, invalid RS256 signature, `iss` mismatch, `aud` mismatch, expired `exp` or future `nbf` (>30s skew). |
| `403 Forbidden` | `trust_rule_denied` | Cryptographically valid GitHub JWT, but no enabled `github_oidc_trust_rules` row matches, `pull_request_target` rejected, fork PR attempted `apply`, or requested workspace falls outside the matched rule's `project_id`/`workspace_id`. |
| `409 Conflict` | `jti_replayed` | The JWT's `jti` was already exchanged previously (replay prevention). |
| `413 Payload Too Large` | `payload_too_large` | Body exceeds `16 KiB`. |
| `429 Too Many Requests` | `rate_limited` | Per-IP / per-repository exchange burst limit exceeded. |
| `503 Service Unavailable` | `jwks_unavailable` | Upstream GitHub JWKS endpoint unreachable and no valid cached key exists (`Retry-After: 5`). |

---

### 2.3 WebCrypto RS256 Verification & JWKS Caching (`packages/oidc`)

Because `packages/oidc` is a pure-TypeScript core package (zero `@cloudflare/*` or `node:*` imports), the verifier takes a tiny `JwksCachePort` injected by `apps/control-plane` (which layers an in-isolate `Map<kid, CryptoKey>` on top of Cloudflare's `caches.default`).

```typescript
// packages/oidc/src/github-jwks.ts
export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com" as const;
export const GITHUB_OIDC_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks" as const;
export const MAX_CLOCK_SKEW_SECONDS = 30;
export const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;        // 5 minutes normal cache
export const JWKS_MISS_REFRESH_COOLDOWN_MS = 30 * 1000; // Anti-kid-spray DoS guard (max 1 refresh / 30s)

export interface GitHubOidcClaims {
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly sub: string;
  readonly exp: number;
  readonly nbf?: number;
  readonly iat: number;
  readonly jti: string;
  readonly repository: string;            // e.g. "acme/infra-network"
  readonly repository_owner: string;      // e.g. "acme"
  readonly repository_id?: string;
  readonly repository_owner_id?: string;
  readonly repository_visibility?: "public" | "private" | "internal";
  readonly actor: string;                 // GitHub username that triggered workflow
  readonly actor_id?: string;
  readonly sha: string;                   // 40-char commit SHA
  readonly ref: string;                   // e.g. "refs/heads/main" or "refs/pull/42/merge"
  readonly ref_type?: "branch" | "tag";
  readonly head_ref?: string;             // Set on pull_request events
  readonly base_ref?: string;             // Set on pull_request events
  readonly event_name: string;            // e.g. "pull_request", "push", "workflow_dispatch"
  readonly workflow: string;
  readonly workflow_ref: string;          // Caller workflow ref
  readonly job_workflow_ref: string;      // Executed (reusable or local) workflow ref!
  readonly run_id: string;
  readonly run_number: string;
  readonly run_attempt: string;
  readonly environment?: string;          // Present ONLY when job runs inside a GitHub Environment
}

export interface JwksKeyResolver {
  getRsaPublicKey(kid: string): Promise<CryptoKey | null>;
}

/**
 * Pure WebCrypto RS256 verifier for GitHub Actions OIDC JWTs.
 * Enforces alg=RS256, exact iss, exact aud, exp/nbf <= 30s skew, and required GitHub claims.
 */
export async function verifyGitHubOidcJwt(params: {
  readonly jwt: string;
  readonly expectedAudience: string; // e.g. "https://tf.acme.internal"
  readonly keyResolver: JwksKeyResolver;
  readonly nowEpochSeconds?: number;
}): Promise<{ ok: true; claims: GitHubOidcClaims } | { ok: false; reason: string }> {
  const parts = params.jwt.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed_jwt_segments" };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown; typ?: unknown }>(headerB64);
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    return { ok: false, reason: "invalid_jwt_header" };
  }

  const publicKey = await params.keyResolver.getRsaPublicKey(header.kid);
  if (!publicKey) {
    return { ok: false, reason: "unknown_kid" };
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signatureBytes = decodeBase64UrlBytes(sigB64);
  if (!signatureBytes) {
    return { ok: false, reason: "invalid_signature_encoding" };
  }

  const sigValid = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    publicKey,
    signatureBytes,
    signingInput,
  );
  if (!sigValid) {
    return { ok: false, reason: "invalid_signature" };
  }

  const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
  if (!payload) {
    return { ok: false, reason: "malformed_payload" };
  }

  const now = params.nowEpochSeconds ?? Math.floor(Date.now() / 1000);

  if (payload["iss"] !== GITHUB_OIDC_ISSUER) {
    return { ok: false, reason: "issuer_mismatch" };
  }

  const rawAud = payload["aud"];
  const audList = Array.isArray(rawAud) ? rawAud : typeof rawAud === "string" ? [rawAud] : [];
  if (!audList.includes(params.expectedAudience)) {
    return { ok: false, reason: "audience_mismatch" };
  }

  const exp = payload["exp"];
  const nbf = payload["nbf"];
  const iat = payload["iat"];
  if (typeof exp !== "number" || typeof iat !== "number") {
    return { ok: false, reason: "missing_time_claims" };
  }
  if (now > exp + MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: "token_expired" };
  }
  if (typeof nbf === "number" && now + MAX_CLOCK_SKEW_SECONDS < nbf) {
    return { ok: false, reason: "token_not_yet_valid" };
  }

  // Enforce presence of core GitHub provenance claims (including jti for replay resistance)
  const requiredStrings = [
    "sub",
    "jti",
    "repository",
    "repository_owner",
    "actor",
    "sha",
    "ref",
    "event_name",
    "job_workflow_ref",
    "run_id",
  ] as const;

  for (const field of requiredStrings) {
    if (typeof payload[field] !== "string" || (payload[field] as string).length === 0) {
      return { ok: false, reason: `missing_claim_${field}` };
    }
  }

  return { ok: true, claims: payload as unknown as GitHubOidcClaims };
}
```

**Worker-Side JWKS Adapter (`apps/control-plane/src/adapters/github-jwks-cache.ts`):**
1. Checks in-isolate `Map<kid, { key: CryptoKey; expiresAtMs: number }>`.
2. On miss, checks `caches.default.match(GITHUB_OIDC_JWKS_URL)` (cached for `300s`).
3. If `kid` is still missing (GitHub key rotation), checks `Date.now() - lastForcedRefreshMs >= 30_000` (single-flight promise deduplication across concurrent isolate requests so an attacker sending random `kid` headers cannot trigger outbound fetch amplification!).
4. Fetches `https://token.actions.githubusercontent.com/.well-known/jwks` with a 5-second `AbortSignal.timeout(5000)`, validates every JWK (`kty === "RSA"`, `use === "sig"`, `alg === "RS256"`), imports via `crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"])`, updates both isolate Map and `caches.default`.

---

### 2.4 Complete D1 SQLite `STRICT` Schema (`0002_github_oidc_trust.sql`)

All inbound GitHub OIDC trust rules, replay guard entries, and CI token metadata reside in **bounded D1** (dozens to hundreds of trust rules; `ci_oidc_jti_replay` entries live for at most 10 minutes and are lazily pruned).

```sql
-- apps/control-plane/migrations/0002_github_oidc_trust.sql
PRAGMA foreign_keys = ON;

-- 1. Declarative GitHub Actions OIDC Trust Rules (bounded org config)
CREATE TABLE github_oidc_trust_rules (
  id                         TEXT PRIMARY KEY,              -- 'ghoidc-<ulid>'
  name                       TEXT NOT NULL UNIQUE,          -- e.g. 'prod-network-main-apply'
  repository_pattern         TEXT NOT NULL,                 -- Glob e.g. 'acme/infra-network' or 'acme/app-*'
  workflow_ref_pattern       TEXT NOT NULL,                 -- Glob on job_workflow_ref, e.g. 'acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main'
  ref_pattern                TEXT NOT NULL,                 -- Glob on ref, e.g. 'refs/heads/main' or 'refs/pull/*/merge'
  environment                TEXT,                          -- Exact GitHub Environment name (NULL = any/none; non-NULL = exact match required!)
  project_id                 TEXT REFERENCES projects_index(id) ON DELETE CASCADE,   -- NULL only for org-wide read/plan rules
  workspace_id               TEXT REFERENCES workspaces_index(id) ON DELETE CASCADE, -- Optional single-workspace pin (must belong to project_id if both set)
  max_permission             TEXT NOT NULL CHECK (max_permission IN ('read', 'plan', 'apply')),
  allow_pull_request_target  INTEGER NOT NULL DEFAULT 0 CHECK (allow_pull_request_target IN (0, 1)),
  token_ttl_seconds          INTEGER NOT NULL DEFAULT 900 CHECK (token_ttl_seconds BETWEEN 60 AND 3600),
  enabled                    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  managed_by_iac             INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_iac IN (0, 1)),
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  -- Enforce scope hygiene: 'apply' rules MUST be scoped to a project or workspace (never org-wide wildcard)
  CHECK (max_permission != 'apply' OR project_id IS NOT NULL OR workspace_id IS NOT NULL)
) STRICT;

CREATE INDEX idx_gh_oidc_rules_enabled ON github_oidc_trust_rules(enabled) WHERE enabled = 1;
CREATE INDEX idx_gh_oidc_rules_project ON github_oidc_trust_rules(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_gh_oidc_rules_workspace ON github_oidc_trust_rules(workspace_id) WHERE workspace_id IS NOT NULL;

-- 2. Short-lived JTI Replay Prevention Table (GitHub OIDC JWTs expire in ~5 min)
--    Written atomically on first-primary; expired rows pruned opportunistically on insert.
CREATE TABLE ci_oidc_jti_replay (
  jti        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL                               -- Unix epoch seconds (jwt.exp + 60s skew buffer)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_ci_oidc_jti_exp ON ci_oidc_jti_replay(expires_at);

-- 3. Extend api_tokens (Tier 6: 'ci' -> prefix 'tfc_ci_')
--    (Integrated directly into 0001_initial.sql on greenfield deployments, or migrated cleanly)
--    tier CHECK becomes: ('user', 'team', 'org', 'ci', 'exec', 'boot')
--    prefix CHECK includes: 'tfc_ci_'
--    Additional nullable columns on api_tokens:
ALTER TABLE api_tokens ADD COLUMN ci_trust_rule_id     TEXT REFERENCES github_oidc_trust_rules(id) ON DELETE SET NULL;
ALTER TABLE api_tokens ADD COLUMN ci_scope_json        TEXT; -- {"projectId":"prj-...","workspaceId":"ws-...","maxPermission":"plan"}
ALTER TABLE api_tokens ADD COLUMN actor_metadata_json  TEXT; -- {"github_actor":"alice","github_repo":"acme/infra","github_sha":"...","github_run_id":"...","github_workflow_ref":"...","github_event_name":"pull_request","github_ref":"refs/pull/42/merge","github_environment":null,"github_jti":"..."}

CREATE INDEX idx_api_tokens_ci_exp ON api_tokens(expires_at) WHERE tier = 'ci' AND revoked_at IS NULL;
```

**Why `ci_oidc_jti_replay` stays strictly bounded (<1 MB):** GitHub OIDC tokens expire in 300 seconds. Every exchange transaction executes `DELETE FROM ci_oidc_jti_replay WHERE expires_at < ?now LIMIT 50` inside the same `first-primary` D1 batch as `INSERT INTO ci_oidc_jti_replay`, guaranteeing the table only ever holds JTIs from the last ~6 minutes.

---

### 2.5 Deterministic Claim Matching & Least-Privilege Ceiling Algorithm (`packages/oidc`)

All pattern matching uses our linear-time, non-RegExp glob matcher (`packages/domain/src/glob.ts`) so maliciously crafted claims or patterns can never cause ReDoS.

**Key Security Rules Enforced Deterministically:**
1. **`pull_request_target` Default Rejection:** GitHub's `pull_request_target` runs the base branch's workflow with elevated permissions while potentially checking out untrusted fork code. Any JWT with `event_name === "pull_request_target"` is **rejected unconditionally** unless the matching rule explicitly sets `allow_pull_request_target = true`, and even then is **hard-capped to `'plan'`** (never `'apply'`).
2. **Hard Fork / Pull Request `apply` Prohibition:** GitHub Actions `pull_request` (and `pull_request_target`) events — including fork PRs (`refs/pull/*/merge`) — are **NEVER** eligible for `'apply'` permission, regardless of how broadly a rule was written. `apply` requires a trusted non-PR trigger (`push`, `merge_group`, `workflow_dispatch`, `release`, or `schedule`) matching the rule's `ref_pattern` (e.g., `refs/heads/main`) and optional `environment` (e.g., `production`).
3. **Exact Environment Match When Required:** If `rule.environment !== null`, `claims.environment` MUST equal `rule.environment` verbatim (case-sensitive). If `rule.environment === null`, jobs both with and without an environment may match.
4. **Deterministic Multi-Rule Resolution:** If multiple enabled rules match the JWT and cover the target `(projectId, workspaceId)`, we rank by **specificity** (exact `workspace_id` > `project_id` > org-wide; exact `environment` > wildcard; higher `max_permission` only after explicit target-scope match) and clamp the resulting permission to `min(matchedRule.maxPermission, requestedPermission, eventHardCeiling)`.

```typescript
// packages/oidc/src/github-trust-matcher.ts
import { matchGlob } from "@terroir/domain/glob";
import type { GitHubOidcClaims } from "./github-jwks.js";

export type CiPermission = "read" | "plan" | "apply";

const PERMISSION_RANK: Record<CiPermission, number> = {
  read: 1,
  plan: 2,
  apply: 3,
};

export interface GitHubOidcTrustRule {
  readonly id: string;
  readonly name: string;
  readonly repositoryPattern: string;     // e.g. "acme/infra-*"
  readonly workflowRefPattern: string;    // e.g. "acme/.github/.github/workflows/terroir.yml@refs/heads/main"
  readonly refPattern: string;            // e.g. "refs/heads/main" or "refs/pull/*/merge"
  readonly environment: string | null;    // Exact match if non-null
  readonly projectId: string | null;
  readonly workspaceId: string | null;
  readonly maxPermission: CiPermission;
  readonly allowPullRequestTarget: boolean;
  readonly tokenTtlSeconds: number;       // 60..3600
  readonly enabled: boolean;
}

export interface TargetScope {
  readonly projectId?: string;
  readonly workspaceId?: string;
}

export interface MatchRequest {
  readonly claims: GitHubOidcClaims;
  readonly rules: readonly GitHubOidcTrustRule[];
  readonly target?: TargetScope;
  readonly requestedPermission?: CiPermission;
  readonly requestedTtlSeconds?: number;
}

export interface MatchedCiGrant {
  readonly ok: true;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly grantedPermission: CiPermission;
  readonly effectiveScope: {
    readonly projectId: string | null;
    readonly workspaceId: string | null;
  };
  readonly ttlSeconds: number;
  readonly actorMetadata: CiActorMetadata;
}

export interface CiActorMetadata {
  readonly github_actor: string;
  readonly github_repo: string;
  readonly github_sha: string;
  readonly github_run_id: string;
  readonly github_workflow_ref: string;
  readonly github_event_name: string;
  readonly github_ref: string;
  readonly github_environment: string | null;
  readonly github_jti: string;
}

export type MatchResult =
  | MatchedCiGrant
  | { readonly ok: false; readonly reason: string };

const PR_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
]);

function minPermission(a: CiPermission, b: CiPermission): CiPermission {
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

/**
 * Detects untrusted PR / fork execution contexts that MUST NEVER receive 'apply'.
 */
function computeEventPermissionCeiling(claims: GitHubOidcClaims): CiPermission {
  if (PR_EVENTS.has(claims.event_name)) {
    return "plan";
  }
  if (claims.ref.startsWith("refs/pull/")) {
    return "plan";
  }
  return "apply";
}

function ruleCoversTarget(rule: GitHubOidcTrustRule, target?: TargetScope): boolean {
  if (!target?.workspaceId && !target?.projectId) {
    return true;
  }
  if (rule.workspaceId !== null) {
    return target.workspaceId === rule.workspaceId;
  }
  if (rule.projectId !== null) {
    return target.projectId === rule.projectId;
  }
  // Org-wide rule (only valid for read/plan per DDL CHECK constraint)
  return true;
}

function specificityScore(rule: GitHubOidcTrustRule): number {
  let score = 0;
  if (rule.workspaceId !== null) score += 100;
  else if (rule.projectId !== null) score += 50;
  if (rule.environment !== null) score += 20;
  if (!rule.repositoryPattern.includes("*")) score += 10;
  if (!rule.workflowRefPattern.includes("*")) score += 10;
  if (!rule.refPattern.includes("*")) score += 5;
  return score;
}

/**
 * Pure deterministic claim matcher & least-privilege ceiling evaluator.
 */
export function evaluateGitHubOidcTrust(req: MatchRequest): MatchResult {
  const { claims, rules, target, requestedPermission, requestedTtlSeconds } = req;
  const eventCeiling = computeEventPermissionCeiling(claims);

  // Explicit early block: caller explicitly asked for 'apply' from a PR / fork context
  if (requestedPermission === "apply" && eventCeiling !== "apply") {
    return { ok: false, reason: "apply_forbidden_on_pull_request_or_fork" };
  }

  const candidates: Array<{
    rule: GitHubOidcTrustRule;
    effectivePermission: CiPermission;
    score: number;
  }> = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;

    // 1. Explicit opt-in gate for pull_request_target footgun
    if (claims.event_name === "pull_request_target" && !rule.allowPullRequestTarget) {
      continue;
    }

    // 2. Repository glob match (case-insensitive per GitHub repo naming)
    if (!matchGlob(rule.repositoryPattern.toLowerCase(), claims.repository.toLowerCase())) {
      continue;
    }

    // 3. Executed workflow ref pinning (uses job_workflow_ref, NOT caller workflow_ref!)
    if (!matchGlob(rule.workflowRefPattern, claims.job_workflow_ref)) {
      continue;
    }

    // 4. Git ref glob match (e.g. refs/heads/main, refs/pull/*/merge, refs/tags/v*)
    if (!matchGlob(rule.refPattern, claims.ref)) {
      continue;
    }

    // 5. Exact GitHub Environment match when configured on the rule
    if (rule.environment !== null && claims.environment !== rule.environment) {
      continue;
    }

    // 6. Project / Workspace scope containment
    if (!ruleCoversTarget(rule, target)) {
      continue;
    }

    // 7. Compute least-privilege permission ceiling
    let effectivePermission = minPermission(rule.maxPermission, eventCeiling);
    if (requestedPermission) {
      if (PERMISSION_RANK[effectivePermission] < PERMISSION_RANK[requestedPermission]) {
        // This rule cannot satisfy the caller's requested permission
        continue;
      }
      effectivePermission = minPermission(effectivePermission, requestedPermission);
    }

    candidates.push({
      rule,
      effectivePermission,
      score: specificityScore(rule),
    });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      reason:
        claims.event_name === "pull_request_target"
          ? "pull_request_target_rejected"
          : "no_matching_trust_rule",
    };
  }

  // Deterministic tie-break: highest specificity -> highest permitted ceiling -> lexical rule.id
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const permDiff = PERMISSION_RANK[b.effectivePermission] - PERMISSION_RANK[a.effectivePermission];
    if (permDiff !== 0) return permDiff;
    return a.rule.id.localeCompare(b.rule.id);
  });

  const best = candidates[0]!;
  const maxRuleTtl = Math.min(Math.max(best.rule.tokenTtlSeconds, 60), 3600);
  const ttlSeconds =
    requestedTtlSeconds !== undefined
      ? Math.min(Math.max(Math.floor(requestedTtlSeconds), 60), maxRuleTtl)
      : maxRuleTtl;

  // Narrow minted token scope to the requested workspace when provided (least privilege!)
  const effectiveWorkspaceId = target?.workspaceId ?? best.rule.workspaceId;
  const effectiveProjectId = target?.projectId ?? best.rule.projectId;

  return {
    ok: true,
    ruleId: best.rule.id,
    ruleName: best.rule.name,
    grantedPermission: best.effectivePermission,
    effectiveScope: {
      projectId: effectiveProjectId,
      workspaceId: effectiveWorkspaceId,
    },
    ttlSeconds,
    actorMetadata: {
      github_actor: claims.actor,
      github_repo: claims.repository,
      github_sha: claims.sha,
      github_run_id: claims.run_id,
      github_workflow_ref: claims.job_workflow_ref,
      github_event_name: claims.event_name,
      github_ref: claims.ref,
      github_environment: claims.environment ?? null,
      github_jti: claims.jti,
    },
  };
}
```

### 2.6 RBAC Integration for Tier 6 `tfc_ci_` Tokens (`packages/rbac`)

When a request arrives on `/api/v2/*` with `Authorization: Bearer tfc_ci_...`:
1. The Auth Middleware looks up `SHA-256(token)` in D1 `api_tokens` (`revoked_at IS NULL AND expires_at > now`).
2. `packages/rbac` evaluates the `ci` tier **strictly within `ci_scope_json`** (never inheriting any human `org_role` or wildcard org admin rights):
   - **Scope Gate:** The target workspace/project MUST match `ci_scope_json.workspaceId` (if set) and `ci_scope_json.projectId` (if set). Cross-workspace reads are allowed **only** for `data.tfe_outputs` when explicitly authorized via `remote_state_consumer_ids` / `global_remote_state`.
   - **Permission Ceiling Map:**
     - `read`: `read_workspace`, `read_runs`, `read_state_outputs` (non-sensitive), `read_variables` (metadata/non-sensitive).
     - `plan`: All `read` + create **speculative** configuration versions (`speculative: true`), create **speculative / plan-only** runs (`plan-only: true` or `speculative: true`), cancel own speculative runs, read plan logs & redacted plan JSON. **Explicitly denied:** non-speculative runs, `actions/apply`, `actions/lock`, `actions/unlock`, `actions/force-unlock`, state writes.
     - `apply`: All `plan` + create non-speculative configuration versions, create mutating runs (including `is-destroy: true` if workspace allows destroy), confirm/discard/cancel runs (`actions/apply`, `actions/discard`, `actions/cancel`), read outputs after apply.
   - **Permanent Denials for ALL `tfc_ci_` Tokens (Even `apply`):**
     - Cannot create, list, or revoke API tokens (`403`).
     - Cannot mutate RBAC, Teams, `github_oidc_trust_rules`, OIDC provider configs, or Cloudflare Access mappings (`403`).
     - Cannot invoke `actions/force-unlock`, `actions/force-cancel`, or state rollback (`403` — human operator actions only).
3. **Provenance Propagation:** Every run created by a `tfc_ci_` token persists `actor_metadata_json` on `RunDO` (displayed cleanly in the Run Detail UI as *"Triggered by GitHub Actions · `alice` · `acme/infra@a1b2c3d` · Run #12345"*) and attaches the exact fields to every `AuditSinkDO` event written to R2.

---

## 3. First-Party GitHub Action Suite (`actions/terroir-auth/` & `actions/terroir-run/`)

Both actions live directly inside our `pnpm` monorepo and are bundled with **`rolldown`** into single-file ESM entrypoints (`dist/index.mjs`, `dist/post.mjs`) targeting **Node 22 (`using: 'node22'`)**.

- **Why Node 22 bundled JS instead of Docker Actions:** Zero container pull/build latency (**<150 ms** cold start vs. 15–45s for Docker actions), runs identically on `ubuntu-latest`, `macos-latest`, `windows-latest`, and self-hosted runners without Docker-in-Docker.
- **Monorepo Layout:**
  ```text
  actions/
  ├── shared/                     # @terroir/actions-shared (TFC v2 HTTP client, STX/ETX log streamer, tar.gz packer, PR Markdown formatter)
  ├── terroir-auth/               # Published/tagged as <org>/terroir/actions/terroir-auth@v1
  │   ├── action.yml
  │   ├── src/index.ts
  │   └── dist/index.mjs          # Checked-in rolldown bundle (CI verifies dist is up to date)
  └── terroir-run/                # Published/tagged as <org>/terroir/actions/terroir-run@v1
      ├── action.yml
      ├── src/index.ts
      ├── src/post.ts             # Graceful cancellation hook on superseded/canceled CI jobs
      └── dist/
          ├── index.mjs
          └── post.mjs
  ```

---

### 3.1 Minimal Composable Action: `actions/terroir-auth/`

Designed for teams who want to run **stock `terraform` CLI** commands (`terraform init`, `terraform plan`, `terraform apply`, `terraform output`, or `hashicorp/tfe` provider runs) directly inside GitHub Actions using `cloud {}` with zero static `TFE_TOKEN` secrets.

#### `actions/terroir-auth/action.yml`

```yaml
name: "terroir Auth (OIDC)"
description: "Exchange a GitHub Actions OIDC JWT for a short-lived, least-privilege terroir Bearer token and export TF_TOKEN_<hostname>."
inputs:
  hostname:
    description: "terroir control-plane hostname (without https://), e.g. tf.acme.internal"
    required: true
  organization:
    description: "terroir organization name"
    required: true
  workspace:
    description: "Optional workspace name to pin the token's scope to a single workspace"
    required: false
  permission:
    description: "Requested maximum permission: read | plan | apply (clamped by server trust rule)"
    required: false
    default: "plan"
  token-ttl:
    description: "Requested token TTL in seconds (60..3600, clamped by server trust rule)"
    required: false
    default: "900"
  export-tf-token:
    description: "Automatically export TF_TOKEN_<hostname_underscored> to subsequent steps"
    required: false
    default: "true"
  cf-access-client-id:
    description: "Optional Cloudflare Access Service Token Client ID (if org enforces edge Service Auth on /api/v1/ci/token-exchange)"
    required: false
  cf-access-client-secret:
    description: "Optional Cloudflare Access Service Token Client Secret"
    required: false
outputs:
  token:
    description: "Short-lived tfc_ci_ Bearer token (automatically masked via core.setSecret)"
  token-id:
    description: "Audit correlation token ID (at-...)"
  expires-at:
    description: "ISO-8601 UTC expiration timestamp"
  d1-bookmark:
    description: "D1 session bookmark for read-your-writes consistency"
  tf-token-env-var:
    description: "Name of the exported TF_TOKEN_* environment variable (e.g. TF_TOKEN_tf_acme_internal)"
runs:
  using: "node22"
  main: "dist/index.mjs"
```

#### Behavior & 4-Line Usage Example

1. Calls `core.getIDToken("https://" + hostname)` (requires `permissions: { id-token: write }`).
2. `POST https://<hostname>/api/v1/ci/token-exchange` (attaching optional `CF-Access-Client-Id` / `CF-Access-Client-Secret` if configured).
3. Immediately masks the returned `token` via **`core.setSecret(data.token)`** before touching any output or environment variable.
4. Sanitizes `hostname` per HashiCorp's official `TF_TOKEN_` convention (`hostname.toLowerCase().replace(/[^a-z0-9]/g, "_")` -> `TF_TOKEN_tf_acme_internal`) and calls `core.exportVariable(envVarName, data.token)` when `export-tf-token: "true"`.

```yaml
- uses: acme/terroir/actions/terroir-auth@v1
  with:
    hostname: tf.acme.internal
    organization: acme
    workspace: prod-us-east-1
    permission: plan
- run: terraform init && terraform plan
```

---

### 3.2 Batteries-Included CI/PR Action: `actions/terroir-run/`

Drives complete remote runs (packaging working directory -> streaming live logs -> structured redacted plan summary -> idempotent PR comment upsert -> Check Run & Step Summary -> approval/apply -> outputs -> cancellation hook) using **100% standard `/api/v2/*` endpoints**.

#### Complete `actions/terroir-run/action.yml`

```yaml
name: "terroir Run"
description: "Execute remote Terraform plans, applies, and destroys on terroir via keyless GitHub OIDC with live logs, PR summary comments, and Check Runs."
inputs:
  hostname:
    description: "terroir control-plane hostname (without https://), e.g. tf.acme.internal"
    required: true
  organization:
    description: "terroir organization name"
    required: true
  workspace:
    description: "Target workspace name"
    required: true
  working-directory:
    description: "Local directory to package and upload (defaults to workspace working-directory or '.')"
    required: false
    default: "."
  mode:
    description: "Execution mode: speculative-plan | plan | apply | destroy"
    required: false
    default: "speculative-plan"
  auto-approve:
    description: "For mode=apply|destroy: automatically confirm the run after a clean plan (use with GitHub Environment protection). If false, pauses at terroir's Web UI Approval Gate."
    required: false
    default: "false"
  wait:
    description: "Wait for run completion (including human approval when auto-approve=false). Set false with auto-approve=false to exit once the plan is ready for Web UI review."
    required: false
    default: "true"
  comment-pr:
    description: "Post plan/apply summary on the triggering pull request"
    required: false
    default: "true"
  comment-mode:
    description: "PR comment behavior: upsert | append | none"
    required: false
    default: "upsert"
  check-run:
    description: "Create/update a native GitHub Check Run with plan summary (requires checks: write)"
    required: false
    default: "true"
  step-summary:
    description: "Write Markdown plan/apply summary to $GITHUB_STEP_SUMMARY"
    required: false
    default: "true"
  var-file:
    description: "Optional path (or newline-separated paths) to .tfvars / .tfvars.json file(s) relative to working-directory"
    required: false
  vars:
    description: "Optional newline-separated KEY=VALUE run-scoped Terraform variables"
    required: false
  targets:
    description: "Optional newline-separated resource addresses for -target"
    required: false
  replace:
    description: "Optional newline-separated resource addresses for -replace"
    required: false
  message:
    description: "Custom run message (auto-enriched with commit SHA, PR#, actor, and workflow run URL)"
    required: false
  token-ttl:
    description: "Requested OIDC-exchanged token TTL in seconds (60..3600)"
    required: false
    default: "900"
  github-token:
    description: "GitHub token used for PR comments and Check Runs"
    required: false
    default: "${{ github.token }}"
  cf-access-client-id:
    description: "Optional Cloudflare Access Service Token Client ID"
    required: false
  cf-access-client-secret:
    description: "Optional Cloudflare Access Service Token Client Secret"
    required: false

outputs:
  run-id:
    description: "Created terroir run ID (run-...)"
  run-url:
    description: "Direct deep link to the Run Detail page in the terroir Web UI"
  status:
    description: "Final run status (planned_and_finished, planned, applied, errored, canceled, discarded)"
  has-changes:
    description: "Whether the plan detected resource changes ('true' | 'false')"
  add-count:
    description: "Number of resources to add"
  change-count:
    description: "Number of resources to change in-place"
  destroy-count:
    description: "Number of resources to destroy"
  replace-count:
    description: "Number of resources to replace (delete+create or create+delete)"
  plan-summary-markdown:
    description: "Rendered Markdown plan summary"
  outputs-json:
    description: "JSON map of non-sensitive workspace outputs after apply (sensitive values redacted to null)"

runs:
  using: "node22"
  main: "dist/index.mjs"
  post: "dist/post.mjs"
```

---

#### Step-by-Step Execution Lifecycle (100% Standard `/api/v2/*` API)

Every HTTP call after Step 1 attaches `Authorization: Bearer <tfc_ci_token>`, `Content-Type: application/vnd.api+json`, and `X-Terroir-D1-Bookmark: <latestBookmark>` (updating `<latestBookmark>` from every response header for strict read-your-writes consistency).

##### Step 1 — Exchange GitHub OIDC JWT
- Derive required permission from `mode`:
  - `speculative-plan` or `plan` -> `permission: "plan"`
  - `apply` or `destroy` -> `permission: "apply"`
- Call `core.getIDToken("https://" + hostname)` -> `POST /api/v1/ci/token-exchange` with `{ jwt, organization, workspace, permission, ttl_seconds }`.
- Call **`core.setSecret(token)`** immediately.
- *(Security detail: We NEVER write the `tfc_ci_` Bearer token to `core.saveState()`! If `post.ts` needs to cancel an interrupted run, `post.ts` mints a fresh 60-second `plan`-scoped OIDC token directly via `core.getIDToken()`, keeping credentials completely off the runner filesystem.)*

##### Step 2 — Resolve Workspace (`GET /api/v2/organizations/:org/workspaces/:name`)
- Fetches authoritative workspace ID (`ws-*`), configured `working-directory`, `execution-mode`, and `terraform-version`.
- Fails fast with an actionable annotation (`::error::`) if workspace is not found (`404`) or configured for `local` execution mode.

##### Step 3 — Deterministic `.tar.gz` Packaging & Configuration Version Upload
1. **Deterministic Tarball Builder (`actions/shared/src/tarball.ts`):**
   - Walks `working-directory` (or repo root when `workspace.working-directory` is set so sibling `../modules` remain accessible; warns clearly if `working-directory` is outside repo root).
   - Evaluates **`.terraformignore`** rules (matching HashiCorp's `go-slug` semantics) and unconditionally excludes `.git/`, `.terraform/`, `.terraform.lock.hcl`? *(Note: **PRESERVE `.terraform.lock.hcl`** so provider checksums are honored by Terraform `>1.17`!)* — excludes `.git/`, `.terraform/`, `*.tfstate`, `*.tfstate.*`, and `crash.log`.
   - Sorts entries lexicographically, normalizes `mtime = 0`, `uid = 0`, `gid = 0`, and compresses with gzip (`level: 6`, `mtime: 0`) for reproducible SHA-256 digests.
   - Enforces a local pre-flight cap of **`250 MiB`** matching our server's `413` limit.
2. **Create Configuration Version (`POST /api/v2/workspaces/:wsId/configuration-versions`):**
   ```json
   {
     "data": {
       "type": "configuration-versions",
       "attributes": {
         "auto-queue-runs": false,
         "speculative": true,
         "provisional": false
       }
     }
   }
   ```
   *(Set `speculative: true` ONLY for `mode === "speculative-plan"`; set `speculative: false` for `plan`, `apply`, and `destroy` so non-speculative applies can later promote or commit `latest_committed_cv_id` for `DriftWorkflow`!)*
3. **Upload Tarball (`PUT <upload-url>`):**
   - Sends raw `.tar.gz` bytes to the returned `/signed/{sig}.{exp}/configuration-versions/:cvId/upload` URL with `Content-Type: application/octet-stream` and **explicitly NO `Authorization` header** (matching `go-tfe` quirk #6 in Doc 03 §5.2).
   - Polls `GET /api/v2/configuration-versions/:cvId` until `status === "uploaded"`.

##### Step 4 — Create Run (`POST /api/v2/runs`)
- Parses optional `var-file` (`.tfvars` / `.tfvars.json`) and `vars` (`KEY=VALUE`) into `attributes.variables: [{ key, value }]` (standard `tfe.v2.1` `CliRunVariables`).
- Composes rich GitHub provenance in `attributes.message` (in addition to the server-verified `actor_metadata_json` from the `tfc_ci_` token):
  ```text
  GitHub Actions: PR #142 (a1b2c3d) by @alice — https://github.com/acme/infra/actions/runs/987654321
  ```
- Sends `POST /api/v2/runs`:
  - `plan-only`: `mode === "speculative-plan" || mode === "plan"`
  - `is-destroy`: `mode === "destroy"`
  - `auto-apply`: `false` *(we explicitly call `actions/apply` in Step 8 when `auto-approve: true` so the Action always streams plan logs, posts PR/Check Run summaries, and checks exit states cleanly before confirming — or passes `auto-apply: true` only when explicitly desired)*
  - `target-addrs`: parsed from `targets`
  - `replace-addrs`: parsed from `replace`
  - `relationships`: `{ workspace: { data: { id: wsId, type: "workspaces" } }, "configuration-version": { data: { id: cvId, type: "configuration-versions" } } }`
- Immediately saves non-secret cancellation metadata via `core.saveState`:
  - `run_id`, `hostname`, `organization`, `workspace`, `mode`, `run_terminal: "false"`.
- Exports `run-id` and `run-url` (`https://<hostname>/workspaces/<wsId>/runs/<runId>`) immediately so downstream steps have the link even on failure.

##### Step 5 — Live Plan Log Streaming (`GET /signed/.../logs?offset=&limit=`)
- Polls `GET /api/v2/runs/:runId?include=plan` (exponential backoff `500ms -> 2000ms`, respecting `Retry-After`) until `plan.attributes["log-read-url"]` is present and status enters `planning` / terminal.
- Streams `GET <log-read-url>?offset=<byteOffset>&limit=65536` (no `Authorization` header):
  - Strips leading ASCII **`STX` (`0x02`)** at byte offset `0`.
  - Buffers partial UTF-8 lines cleanly across chunk boundaries.
  - Wraps verbose initialization & refresh output (`Initializing the backend...` through `Terraform has been successfully initialized!` and `Refreshing state...` lines) inside GitHub Actions collapsible log groups **`::group::Terraform Initialization`** / **`::endgroup::`** so the actual resource diff stands out immediately in the Actions UI.
  - Advances `byteOffset` by exact raw byte length received and terminates loop strictly upon encountering ASCII **`ETX` (`0x03`)** (honoring Doc 03 §5.2 quirk #1).
- Re-polls `GET /api/v2/runs/:runId?include=plan` until `run.attributes.status` reaches a post-plan state (`planned`, `planned_and_finished`, `errored`, `canceled`). *(Because `RunDO` holds `plan.status = "running"` until `is_confirmable = true`, the Confirmation Checkpoint Race Guard works seamlessly for the Action just as it does for stock Terraform CLI!)*

##### Step 6 — Structured Redacted Plan Summary Parsing
- Fetches `GET /api/v2/plans/:planId/json-output-redacted` (falling back to `/json-output` or `plan.attributes` counts if the plan errored before generating JSON).
- Computes exact counts across `resource_changes[]`:
  - `actions = ["create"]` -> `add-count++`
  - `actions = ["update"]` -> `change-count++`
  - `actions = ["delete"]` -> `destroy-count++`
  - `actions = ["delete", "create"]` or `["create", "delete"]` -> **`replace-count++`**
  - `actions = ["no-op"]` or `["read"]` -> ignored
- Extracts a compact, strictly **redacted** resource table (`address`, `action_symbol`: `+` / `~` / `-` / `±`, `type`) and a truncated human-readable plan excerpt (capped safely at **`48 KiB`** so the full Markdown comment never exceeds GitHub's `65,536`-character issue comment limit).

##### Step 7 — PR Comment Upsert, `$GITHUB_STEP_SUMMARY` & Native Check Run

1. **Idempotent PR Comment Upsert (`comment-pr: true`, `comment-mode: upsert`):**
   - Triggered when `github.context.payload.pull_request?.number` is present.
   - Embeds a deterministic, workspace-scoped HTML marker on line 1:
     ```markdown
     <!-- terroir-plan:workspace=acme/prod-us-east-1 -->
     ```
   - Lists existing comments on the PR (`GET /repos/{owner}/{repo}/issues/{pr}/comments?per_page=100`), locates the first comment starting with that exact marker:
     - If found (`comment-mode: upsert`) -> `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}` (zero comment spam across 20 PR pushes!).
     - If not found (or `comment-mode: append`) -> `POST /repos/{owner}/{repo}/issues/{pr}/comments`.
   - **Rendered Markdown Template:**
     ```markdown
     <!-- terroir-plan:workspace=acme/prod-us-east-1 -->
     ### terroir Plan — `acme/prod-us-east-1`

     | Status | Add | Change | Replace | Destroy | Commit |
     | :--- | :---: | :---: | :---: | :---: | :--- |
     | 🟡 **Changes Detected** | `+2` | `~1` | `±1` | `-0` | `a1b2c3d` |

     [View Run `run-01JFK9...` in terroir](https://tf.acme.internal/workspaces/ws-01J.../runs/run-01JFK9...) · [GitHub Actions Job](https://github.com/acme/infra/actions/runs/987654321)

     <details>
     <summary>Resource Changes (4 resources — sensitive values redacted)</summary>

     | Action | Resource Address |
     | :---: | :--- |
     | `+` | `aws_subnet.private[2]` |
     | `+` | `aws_route_table_association.private[2]` |
     | `~` | `aws_security_group.api` |
     | `±` | `aws_launch_template.worker` |

     ```diff
     # Truncated redacted plan excerpt (full log available in terroir Run Detail)
     ...
     ```
     </details>
     ```
2. **GitHub Step Summary (`step-summary: true`):** Writes the identical Markdown summary to `$GITHUB_STEP_SUMMARY` via `core.summary.addRaw(md).write()` (works on both PRs and `main` push/deploy runs!).
3. **Native GitHub Check Run (`check-run: true`):**
   - Creates/updates a Check Run (`name: "terroir / <organization>/<workspace>"`, `head_sha`, `details_url: runUrl`, `conclusion: "success" | "failure" | "action_required" | "cancelled"`, `output: { title, summary, text }`) via `POST /repos/{owner}/{repo}/check-runs`.
   - If the job token lacks `checks: write` (`403 Resource not accessible by integration`), emits a non-fatal `::warning::` rather than failing the Terraform run.

##### Step 8 — Apply & Approval Modes

| Configuration | Exact Execution Flow |
| :--- | :--- |
| **`mode: speculative-plan`** or **`mode: plan`** | Run finishes at `planned_and_finished` (or `errored`). Sets all outputs, marks `run_terminal = "true"`, exits `0` (or `1` on plan error). |
| **`mode: apply` / `destroy`** + **`auto-approve: true`** | If `!hasChanges` -> run already reached `planned_and_finished`, exits `0`. If `hasChanges` -> calls **`POST /api/v2/runs/:runId/actions/apply`** with `{ comment: "Approved via GitHub Actions (<workflow_ref>, env=<environment>, actor=<actor>)" }` -> streams apply logs (`GET /signed/.../applies/:applyId/logs?offset=&limit=`, stripping `STX`, 3-line preamble, and `ETX`) -> fetches **`GET /api/v2/workspaces/:wsId/current-state-version-outputs`** -> masks any `sensitive: true` values to `null` and exports `outputs-json`! |
| **`mode: apply` / `destroy`** + **`auto-approve: false`** + **`wait: false`** | Run stays paused cleanly in `planned` (`step.waitForEvent("run_decision")` in `RunWorkflow` at zero compute cost). Action appends an **"Awaiting Approval in terroir"** callout + deep link to `$GITHUB_STEP_SUMMARY` & Check Run (`conclusion: "action_required"`), marks `run_terminal = "true"` (so `post.ts` does **not** cancel the parked run!), and exits `0`. |
| **`mode: apply` / `destroy`** + **`auto-approve: false`** + **`wait: true`** | Emits the approval link in logs & Check Run, then polls `GET /api/v2/runs/:runId?include=apply` until a human approves (streams apply logs + outputs) or discards/cancels (exits `1`) — capped by the GitHub Actions job timeout and token refresh via a fresh OIDC exchange if waiting >12 minutes! |

##### Step 9 — Explicit Cancellation Hook (`src/post.ts` & `SIGINT`/`SIGTERM`)

When a developer pushes a new commit to a PR while a speculative plan is still running, GitHub Actions' `concurrency: { cancel-in-progress: true }` sends `SIGINT` to `dist/index.mjs` and then executes **`dist/post.mjs`** (even on job cancellation!).

```typescript
// actions/terroir-run/src/post.ts (abridged)
import * as core from "@actions/core";
import { exchangeGitHubOidcToken, cancelRun, getRunStatus } from "@terroir/actions-shared";

async function runPost(): Promise<void> {
  const runId = core.getState("run_id");
  const isTerminal = core.getState("run_terminal") === "true";
  const mode = core.getState("mode");
  if (!runId || isTerminal) {
    return; // Nothing to clean up
  }

  const hostname = core.getState("hostname");
  const organization = core.getState("organization");
  const workspace = core.getState("workspace");

  // Safety rule: NEVER cancel an in-flight mutating apply from a CI post-hook!
  // Only cancel speculative plans, plan-only runs, or queued runs that have not entered 'applying'.
  const auth = await exchangeGitHubOidcToken({
    hostname,
    organization,
    workspace,
    permission: mode === "speculative-plan" || mode === "plan" ? "plan" : "apply",
    ttlSeconds: 60, // Short-lived cleanup token — never persisted to GITHUB_STATE!
  });
  core.setSecret(auth.token);

  const run = await getRunStatus({ hostname, token: auth.token, runId, bookmark: auth.d1Bookmark });
  const status = run.attributes.status;

  if (status === "applying") {
    core.warning(
      `Run ${runId} is actively applying cloud resources. Skipping automatic cancellation to prevent partial state. Inspect in terroir: https://${hostname}/workspaces/${run.workspaceId}/runs/${runId}`,
    );
    return;
  }

  const cancelableStatuses = new Set(["pending", "plan_queued", "planning", "planned"]);
  if (cancelableStatuses.has(status) && (mode === "speculative-plan" || mode === "plan" || status === "pending")) {
    core.info(`GitHub Actions job interrupted — gracefully canceling run ${runId} (status=${status})...`);
    await cancelRun({
      hostname,
      token: auth.token,
      runId,
      bookmark: auth.d1Bookmark,
      comment: "Canceled automatically: GitHub Actions job was superseded or canceled.",
      timeoutMs: 5_000,
    });
  }
}

runPost().catch((err) => {
  core.warning(`terroir-run post cleanup encountered non-fatal error: ${String(err)}`);
});
```

---

## 4. Declarative Bootstrap Configuration & Reusable Org Workflow

### 4.1 Declarative `github_oidc_trust_rules` in `bootstrap` Terraform

Consistent with [Doc 07 §2.2](./07-bootstrap-and-terraform-module.md#22-how-the-module-delivers-under-the-hood), `github_oidc_trust_rules` are managed declaratively via our idempotent Owner-scoped Admin API (`PUT /api/v1/admin/github-oidc-trust-rules/:name` and `DELETE /api/v1/admin/github-oidc-trust-rules/:name`) inside `modules/terroir-org/github_oidc.tf` — requiring **zero custom Terraform provider binaries** in v1.0 while maintaining full Terraform state & drift detection!

#### What Platform Teams Write in `bootstrap/main.tf`

```hcl
# bootstrap/main.tf (excerpt inside module "terroir_org")
module "terroir_org" {
  source = "./modules/terroir-org"

  enabled      = var.control_plane_online
  organization = "acme"
  hostname     = module.cloudflare_infra.hostname

  # ... projects, teams, oidc_providers, workspaces (see Doc 07 §2.1) ...

  # Declarative Inbound GitHub Actions OIDC Trust Rules
  github_oidc_trust_rules = {
    # 1. Speculative PR Plans across core-networking repo (strictly capped to 'plan'!)
    "core-networking-pr-plan" = {
      repository_pattern   = "acme/infra-network"
      workflow_ref_pattern = "acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main"
      ref_pattern          = "refs/pull/*/merge"
      environment          = null
      project              = "core-networking"
      workspace            = null # Covers all workspaces in core-networking for PR plans
      max_permission       = "plan"
      token_ttl_seconds    = 900
    }

    # 2. Production Apply pinned to main branch + GitHub 'production' Environment + reusable workflow!
    "core-networking-prod-apply" = {
      repository_pattern   = "acme/infra-network"
      workflow_ref_pattern = "acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main"
      ref_pattern          = "refs/heads/main"
      environment          = "production" # Requires GitHub Environment protection rules / reviewers
      project              = "core-networking"
      workspace            = "prod-us-east-1"
      max_permission       = "apply"
      token_ttl_seconds    = 1800
    }

    # 3. Self-hosting bootstrap repo: PR plans + main apply with Web UI / Environment approval
    "platform-bootstrap-pr-plan" = {
      repository_pattern   = "acme/tf-platform"
      workflow_ref_pattern = "acme/tf-platform/.github/workflows/platform.yml@refs/pull/*/merge"
      ref_pattern          = "refs/pull/*/merge"
      environment          = null
      project              = "platform-bootstrap"
      workspace            = "platform-bootstrap"
      max_permission       = "plan"
      token_ttl_seconds    = 900
    }

    "platform-bootstrap-main-apply" = {
      repository_pattern   = "acme/tf-platform"
      workflow_ref_pattern = "acme/tf-platform/.github/workflows/platform.yml@refs/heads/main"
      ref_pattern          = "refs/heads/main"
      environment          = "terroir-platform-prod"
      project              = "platform-bootstrap"
      workspace            = "platform-bootstrap"
      max_permission       = "apply"
      token_ttl_seconds    = 1800
    }
  }
}
```

#### Implementation Inside `modules/terroir-org/github_oidc.tf`

```hcl
# modules/terroir-org/github_oidc.tf

variable "github_oidc_trust_rules" {
  description = "Declarative GitHub Actions inbound OIDC trust rules synced to terroir D1."
  type = map(object({
    repository_pattern        = string
    workflow_ref_pattern      = string
    ref_pattern               = string
    environment               = optional(string, null)
    project                   = optional(string, null)
    workspace                 = optional(string, null)
    max_permission            = string # "read" | "plan" | "apply"
    allow_pull_request_target = optional(bool, false)
    token_ttl_seconds         = optional(number, 900)
    enabled                   = optional(bool, true)
  }))
  default = {}

  validation {
    condition = alltrue([
      for k, r in var.github_oidc_trust_rules :
      contains(["read", "plan", "apply"], r.max_permission) &&
      r.token_ttl_seconds >= 60 && r.token_ttl_seconds <= 3600 &&
      (r.max_permission != "apply" || r.project != null || r.workspace != null) &&
      !(r.max_permission == "apply" && r.allow_pull_request_target)
    ])
    error_message = "Each trust rule must use max_permission in [read, plan, apply], TTL 60..3600, scope 'apply' to a project or workspace, and never combine 'apply' with allow_pull_request_target."
  }
}

resource "restapi_object" "github_oidc_trust_rule" {
  for_each = var.enabled ? var.github_oidc_trust_rules : {}

  path         = "/api/v1/admin/github-oidc-trust-rules"
  create_path  = "/api/v1/admin/github-oidc-trust-rules/${urlencode(each.key)}"
  update_path  = "/api/v1/admin/github-oidc-trust-rules/${urlencode(each.key)}"
  read_path    = "/api/v1/admin/github-oidc-trust-rules/${urlencode(each.key)}"
  destroy_path = "/api/v1/admin/github-oidc-trust-rules/${urlencode(each.key)}"

  create_method  = "PUT"
  update_method  = "PUT"
  destroy_method = "DELETE"
  id_attribute   = "name"

  data = jsonencode({
    name                      = each.key
    repository_pattern        = each.value.repository_pattern
    workflow_ref_pattern      = each.value.workflow_ref_pattern
    ref_pattern               = each.value.ref_pattern
    environment               = each.value.environment
    project_id                = each.value.project != null ? tfe_project.this[each.value.project].id : null
    workspace_id              = each.value.workspace != null ? tfe_workspace.this["${each.value.project}/${each.value.workspace}"].id : null
    max_permission            = each.value.max_permission
    allow_pull_request_target = each.value.allow_pull_request_target
    token_ttl_seconds         = each.value.token_ttl_seconds
    enabled                   = each.value.enabled
    managed_by_iac            = true
  })

  depends_on = [tfe_project.this, tfe_workspace.this]
}
```

---

### 4.2 Per-Workspace GitHub Actions OIDC Callers UI & Test Claims Simulator

While most organizations declare `github_oidc_trust_rules` in Terraform (`bootstrap` or per-project Workspace Factories), operators and Workspace Admins also get a first-class interactive management experience directly inside **Workspace Settings → GitHub Actions OIDC Callers** (consistent with our hybrid IaC + Web UI governance model in [Doc 07 §4.1](./07-bootstrap-and-terraform-module.md#41-explicit-project--workspace-management-policy)):

1. **Workspace-Specific & Inherited Rules View:**
   - Lists all rules scoped directly to the workspace (`Scope: This workspace`) alongside inherited rules from its parent Project (`Scope: Inherited from <project>`) and Organization (`Scope: Organization-wide`, `read`/`plan` only).
   - Displays a subtle **`IaC-Managed`** badge on rules created by Terraform (`managed_by_iac = 1`) and lets admins toggle `enabled`, edit workspace-scoped rules, or remove non-IaC rules without leaving the workspace.
2. **`+ Allow Caller` Form with Live Claim Match Preview:**
   - Clean form inputs for **Rule Name**, **Repository Pattern** (e.g., `acme/infra-network`), **Workflow Reference** (e.g., `acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main`), **Branch / Ref Pattern** (`refs/pull/*/merge` or `refs/heads/main`), optional **GitHub Environment** (e.g., `production`), **Max Permission** (`read` | `plan` | `apply`), and **Token TTL** (`60–3600s`, default `900s`).
   - As the operator types patterns, a client-side live preview evaluates sample PR and `main` claims using the exact same pure glob logic from `packages/oidc` and warns immediately if a configuration is overly permissive (e.g., `apply` without an `environment` or wildcard `workflow_ref_pattern`).
3. **"Test OIDC Claims" Dry-Run Simulator (`POST /api/v1/ci/trust-rules/test`):**
   - Allows Workspace Admins and Org Admins to simulate arbitrary GitHub Actions JWT claims **before** pushing a workflow file or opening a PR.
   - **Pre-built Quick Presets in the UI:** One-click buttons populate typical claim payloads for **(a) Pull Request Speculative Plan** (`event_name: "pull_request"`, `ref: "refs/pull/42/merge"`, `environment: null`, `requested_permission: "plan"`), **(b) Main Branch Production Apply** (`event_name: "push"`, `ref: "refs/heads/main"`, `environment: "production"`, `requested_permission: "apply"`), and **(c) Untrusted `pull_request_target` Safety Check** (verifying rejection).
   - **Zero Side Effects:** Calls the exact same pure `evaluateGitHubOidcTrust()` evaluator against live D1 trust rules (`first-unconstrained` or client bookmark), **never** minting a token, **never** inserting into `api_tokens` or `ci_oidc_jti_replay`, and requiring **Workspace Admin** or **Org Admin** RBAC authorization (`403` otherwise).

**Simulator Endpoint Contract (`POST /api/v1/ci/trust-rules/test`):**

```json
// Request
{
  "workspace_id": "ws-01J...",
  "requested_permission": "apply",
  "requested_ttl_seconds": 1800,
  "claims": {
    "repository": "acme/infra-network",
    "job_workflow_ref": "acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main",
    "ref": "refs/heads/main",
    "event_name": "push",
    "environment": "production",
    "actor": "alice"
  }
}

// Response (200 OK)
{
  "matched": true,
  "granted_permission": "apply",
  "effective_ttl_seconds": 1800,
  "matched_rule": {
    "id": "ghoidc-01JFK8...",
    "name": "core-networking-prod-apply",
    "scope_source": "workspace"
  },
  "rule_evaluations": [
    {
      "rule_id": "ghoidc-01JFK7...",
      "rule_name": "core-networking-pr-plan",
      "scope_source": "project",
      "matched": false,
      "failed_check": "ref_pattern",
      "detail": "Claim ref 'refs/heads/main' did not match pattern 'refs/pull/*/merge'"
    },
    {
      "rule_id": "ghoidc-01JFK8...",
      "rule_name": "core-networking-prod-apply",
      "scope_source": "workspace",
      "matched": true,
      "failed_check": null,
      "detail": "All claim checks passed (repository, job_workflow_ref, ref, environment, scope)"
    }
  ]
}
```

---

### 4.3 Copy-Pasteable Reusable Organization Workflow (`.github/workflows/terroir-reusable.yml`)

Placing this reusable workflow in `acme/.github` lets platform teams enforce **linting + formatting + `job_workflow_ref` pinning** across every infrastructure repository in the organization.

```yaml
# acme/.github/.github/workflows/terroir-reusable.yml
name: "terroir Terraform CI/CD (Reusable)"

on:
  workflow_call:
    inputs:
      hostname:
        type: string
        default: "tf.acme.internal"
      organization:
        type: string
        default: "acme"
      workspace:
        type: string
        required: true
      working-directory:
        type: string
        default: "."
      environment:
        type: string
        default: "production"
      auto-approve-on-main:
        type: boolean
        default: true

jobs:
  # Stage 1: Fast static quality gates BEFORE consuming any terroir Container compute
  validate:
    name: "Lint & Format (${{ inputs.workspace }})"
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4

      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "1.17.2"
          terraform_wrapper: false

      - name: Check Terraform formatting
        working-directory: ${{ inputs.working-directory }}
        run: terraform fmt -check -recursive -diff

      - name: Run TFLint
        uses: terraform-linters/setup-tflint@v4
      - working-directory: ${{ inputs.working-directory }}
        run: |
          tflint --init
          tflint --recursive --format=compact

  # Stage 2: Speculative Plan on Pull Requests (cancels cleanly on superseded pushes)
  pr-plan:
    name: "Plan (${{ inputs.workspace }})"
    needs: [validate]
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write       # Required for keyless GitHub OIDC JWT
      pull-requests: write  # Upsert PR summary comment
      checks: write         # Native GitHub Check Run
    steps:
      - uses: actions/checkout@v4

      - name: Run Speculative Plan on terroir
        uses: acme/terroir/actions/terroir-run@v1
        with:
          hostname: ${{ inputs.hostname }}
          organization: ${{ inputs.organization }}
          workspace: ${{ inputs.workspace }}
          working-directory: ${{ inputs.working-directory }}
          mode: speculative-plan
          comment-pr: "true"
          comment-mode: upsert
          check-run: "true"
          step-summary: "true"

  # Stage 3: Protected Production Apply on Merge to main
  apply:
    name: "Apply (${{ inputs.workspace }})"
    needs: [validate]
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: ${{ inputs.environment }} # Enforces GitHub Environment reviewers & branch protection
    permissions:
      contents: read
      id-token: write
      checks: write
    steps:
      - uses: actions/checkout@v4

      - name: Apply on terroir
        uses: acme/terroir/actions/terroir-run@v1
        with:
          hostname: ${{ inputs.hostname }}
          organization: ${{ inputs.organization }}
          workspace: ${{ inputs.workspace }}
          working-directory: ${{ inputs.working-directory }}
          mode: apply
          auto-approve: ${{ inputs.auto-approve-on-main }}
          wait: "true"
          check-run: "true"
          step-summary: "true"
```

### 4.4 15-Line Caller Repository Workflow

Every application or infrastructure repo simply adds this minimal file:

```yaml
# .github/workflows/terraform.yml (in acme/infra-network)
name: "Terraform"
on:
  pull_request:
    paths: ["envs/prod-us-east-1/**", "modules/**"]
  push:
    branches: ["main"]
    paths: ["envs/prod-us-east-1/**", "modules/**"]

concurrency:
  group: tf-prod-us-east-1-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }} # Cancel stale PR plans, NEVER cancel main applies!

jobs:
  prod-us-east-1:
    uses: acme/.github/.github/workflows/terroir-reusable.yml@main
    with:
      workspace: prod-us-east-1
      working-directory: envs/prod-us-east-1
      environment: production
```

---

## 5. Security & Threat Model for Inbound GitHub OIDC

| Threat / Attack Vector | Risk Description | Concrete Engineering Mitigation in `terroir` |
| :--- | :--- | :--- |
| **1. `pull_request_target` Privilege Escalation Footgun** | A workflow triggered by `pull_request_target` runs in the base repo's context (trusted `repository` & `job_workflow_ref`) while checking out untrusted attacker PR code. | `evaluateGitHubOidcTrust()` **rejects `event_name === "pull_request_target"` by default** (`allow_pull_request_target = 0`) and **hard-caps ALL PR events (`pull_request`, `pull_request_target`, `refs/pull/*`) to `'plan'` max** — never `'apply'`. |
| **2. Fork PR Secret Exfiltration or Unauthorized Apply** | External contributor opens a fork PR modifying Terraform config (e.g., `external` data source) attempting to mutate cloud state or read apply credentials. | 1. GitHub Actions denies `id-token: write` to fork PRs by default.<br>2. Even if enabled on an internal fork, `terroir` **hard-blocks `'apply'`** on all `pull_request` / `refs/pull/*` events.<br>3. `terroir`'s outbound cloud OIDC (Doc 07 §3.5) enforces split `run_phase:plan` (read-only IAM role) vs `run_phase:apply` (write IAM role), so speculative plans can never assume write cloud roles. |
| **3. Malicious PR Workflow Edit Escalating to `apply`** | Attacker with branch write access edits `.github/workflows/deploy.yml` on a feature branch to call `mode: apply` directly. | Trust rules match **`job_workflow_ref`** (not just `repository` or `workflow_ref`), pinned to an immutable org reusable workflow (`acme/.github/.github/workflows/terroir-reusable.yml@refs/heads/main`) AND `ref_pattern = "refs/heads/main"` AND `environment = "production"` (protected by GitHub branch rules & required reviewers). |
| **4. Leaked OIDC JWT Replay** | Attacker intercepts a 5-minute GitHub OIDC JWT from network/runner logs and replays it to mint additional `tfc_ci_` tokens. | Every successful exchange atomically inserts `claims.jti` into D1 `ci_oidc_jti_replay` (`first-primary` `PRIMARY KEY`); any replay fails immediately with **`409 Conflict` (`jti_replayed`)** and emits a high-severity `AuditSinkDO` security alert event. |
| **5. Runner Log or `GITHUB_STATE` Token Leakage** | Exchanged `tfc_ci_` token accidentally printed in logs or read by a subsequent untrusted step from runner disk (`GITHUB_STATE`). | 1. Both actions invoke **`core.setSecret(token)`** immediately upon receipt.<br>2. `terroir-run` **never writes tokens to `GITHUB_STATE`** (`post.ts` mints a fresh 60s token only if cleanup is needed).<br>3. Default token TTL is **900s (15 min)** (hard max `3600s`) and scoped to a single workspace (`ws-*`) whenever `workspace` is passed. |
| **6. Compromised CI Token Lateral Movement** | Compromised job attempts to escalate from `tfc_ci_` to org admin, mint long-lived user/team tokens, alter RBAC, or force-unlock another workspace. | `packages/rbac` hard-forbids ALL `tfc_ci_` tokens from minting/revoking tokens, editing RBAC/trust rules/OIDC config, calling `force-unlock`/`force-cancel`, or accessing any workspace outside `ci_scope_json`. |
| **7. JWKS `kid`-Spray DoS Against Worker** | Attacker floods `/api/v1/ci/token-exchange` with forged JWTs containing random `kid` values to force outbound fetches to GitHub JWKS. | Isolate-level single-flight refresh guard limits forced JWKS refreshes to **at most 1 per 30 seconds per isolate**; unknown `kid`s during cooldown fail immediately in <1 ms with `401 Unauthorized` without hitting GitHub or D1. |
| **8. `alg: none` / Key-Confusion / Clock-Skew Bypass** | Attacker crafts unsigned JWT or replays an expired JWT. | Pure WebCrypto verifier strictly requires `header.alg === "RS256"`, exact `iss === "https://token.actions.githubusercontent.com"`, exact `aud === "https://<hostname>"`, and `exp`/`nbf` skew `<= 30s`. |
| **9. Audit Attribution & Non-Repudiation** | Need forensic proof of *which human*, *which repo/commit*, and *which GitHub Actions run* triggered an infrastructure change. | `tfc_ci_` token carries immutable `actor_metadata_json` (`github_actor`, `github_repo`, `github_sha`, `github_run_id`, `github_workflow_ref`, `github_event_name`, `github_environment`, `github_jti`). Every token exchange, run creation, plan, and apply emits structured events to **`AuditSinkDO` -> immutable R2 JSONL**. |
| **10. Static Secret Sprawl** | Static `TFE_TOKEN` in GitHub Secrets or GitHub App PEM key in `terroir` leaks or drifts unrotated. | **Zero static secrets exist on either side** (neither GitHub Secrets nor `terroir` D1/Secrets Store holds any cross-system credential). |

---

## 6. Testing Strategy (Unit, `workerd` Integration & Real Action E2E)

Consistent with our 3-tier test pyramid ([Doc 06](./06-frontend-sync-bootstrap-and-testing.md)), inbound GitHub OIDC and both Actions are verified deterministically with zero external GitHub network dependencies in CI:

### 6.1 Tier 1A — Pure Unit Tests (`packages/oidc/test/github-oidc.test.ts`)

Runs in milliseconds under Vitest (pure Node/WebCrypto, verifying zero Cloudflare/Node imports):
- **RS256 Cryptographic Verification:** Generates ephemeral RSA-2048 keys via `crypto.subtle.generateKey()`, signs valid/tampered JWTs, asserts rejection of `alg: "none"`, `alg: "HS256"`, wrong `kid`, invalid signature bytes, wrong `iss`, wrong `aud`, `exp` expired by `31s` (passes at `29s`), `nbf` in future by `31s`, and missing required GitHub claims (`jti`, `job_workflow_ref`, `sha`, `run_id`).
- **Claim Matcher & Ceiling Matrix:**
  - Repository glob matching (case-insensitive `Acme/Infra-*`), exact `job_workflow_ref` pinning vs branch wildcard, `ref_pattern` (`refs/heads/main`, `refs/pull/*/merge`, `refs/tags/v*`).
  - `environment` exact-match enforcement (`null` matches any; `"production"` rejects missing or `"staging"`).
  - `pull_request_target` rejected by default; when explicitly opted in, still hard-capped to `'plan'`.
  - `pull_request` & `refs/pull/42/merge` unconditionally denied `'apply'` even if a misconfigured rule has `max_permission = 'apply'`.
  - Multi-rule specificity tie-breaking & workspace down-scoping + TTL clamping (`min(requested, rule.ttl, 3600)`).
  - ReDoS resilience check against pathological glob inputs (`a*a*a*...b`).

### 6.2 Tier 1B — `workerd` Integration Tests (`apps/control-plane/test/github-oidc-exchange.test.ts`)

Runs inside real `workerd` via `@cloudflare/vitest-pool-workers` with D1 migrations (`0001_initial.sql` + `0002_github_oidc_trust.sql`) and a mocked JWKS `fetch` interceptor:
- Verifies full `POST /api/v1/ci/token-exchange` flow including JWKS `kid` rotation refresh and 30s anti-DoS cooldown.
- Verifies atomic **`jti` replay rejection (`409 Conflict`)** when submitting the same valid JWT twice.
- Verifies **`X-Terroir-D1-Bookmark`** returned on exchange guarantees immediate read-your-writes recognition of the brand-new `tfc_ci_` token on the very next `/api/v2/organizations/:org/workspaces/:name` call.
- Verifies `tfc_ci_` RBAC enforcement:
  - `plan` token can upload a `speculative: true` config version and start a speculative run, but receives **`403 Forbidden`** on non-speculative `POST /api/v2/runs` and `POST /api/v2/runs/:id/actions/apply`.
  - Workspace-scoped `apply` token receives **`403`/`404`** when targeting a different workspace in the same project.
  - `apply` token receives **`403 Forbidden`** on `/api/v2/users/:id/authentication-tokens`, `/api/v2/workspaces/:id/actions/force-unlock`, and `/api/v1/admin/*`.
- Verifies `AuditSinkDO` receives `ci.oidc_exchange_succeeded`, `ci.oidc_exchange_denied`, and run events carrying full `github_actor`, `github_repo`, `github_sha`, and `github_run_id` provenance.
- Verifies **`POST /api/v1/ci/trust-rules/test`** dry-run simulator returns exact per-rule evaluation diagnostics for PR vs `main`+`production` claim presets with zero rows inserted into `api_tokens` or `ci_oidc_jti_replay`, and enforces Workspace/Org Admin RBAC (`403` for `read`/`plan` users and all `tfc_ci_` tokens).
- Verifies **Non-VCS Backend Contract:** `POST /api/v2/organizations/:org/workspaces` and `PATCH /api/v2/workspaces/:id` with non-null `vcs-repo` return JSON:API `422 Unprocessable Entity` pointing at `/data/attributes/vcs-repo`, while omitted or `null` `vcs-repo` succeeds cleanly and `GET /api/v2/organizations/:org/entitlement-set` reports `"vcs-integrations": false`.

### 6.3 Tier 2 — Real Action End-to-End Test Harness (`tests/e2e/github-actions-e2e.test.ts`)

Boots the real bundled `actions/terroir-auth/dist/index.mjs`, `actions/terroir-run/dist/index.mjs`, and `actions/terroir-run/dist/post.mjs` as child Node 22 processes against a live local `terroir` `workerd` instance:

```mermaid
flowchart LR
    Test["Vitest E2E Runner<br/>(tests/e2e/github-actions-e2e.test.ts)"]
    OIDCMock["Ephemeral Local RSA-2048<br/>GitHub OIDC + JWKS Server<br/>(127.0.0.1:ephemeral)"]
    GHMock["Local Fake GitHub REST API<br/>(PR Comments & Check Runs)"]
    Terroir["Local terroir Control Plane<br/>(workerd + D1 + DOs + R2)"]
    Action["Real Bundled Action Process<br/>(node actions/terroir-run/dist/index.mjs)"]

    Test -->|"Spawns with ACTIONS_ID_TOKEN_REQUEST_URL,<br/>GITHUB_API_URL, GITHUB_STEP_SUMMARY,<br/>GITHUB_OUTPUT, GITHUB_STATE"| Action
    Action -->|"1. Get OIDC JWT"| OIDCMock
    Action -->|"2. POST /api/v1/ci/token-exchange<br/>3. /api/v2/* config, run, logs, outputs"| Terroir
    Terroir -->|"Fetch /.well-known/jwks<br/>(GITHUB_OIDC_JWKS_URL override in test env)"| OIDCMock
    Action -->|"4. Upsert PR comment & Check Run"| GHMock
    Test -->|"Asserts outputs, masked secret,<br/>single upserted comment, RunDO state"| GHMock & Terroir
```

**End-to-End Scenarios Verified in CI:**
1. **`terroir-auth` + Stock Terraform CLI:** Runs `actions/terroir-auth/dist/index.mjs`, verifies `::add-mask::tfc_ci_...` was emitted on stdout, verifies `TF_TOKEN_127_0_0_1` written to `GITHUB_ENV`, and runs real `terraform init && terraform plan` against local `terroir` using that exported env var.
2. **PR Speculative Plan + Comment Upsert:**
   - Run 1 (PR #42, SHA `1111...`): executes `actions/terroir-run/dist/index.mjs` (`mode: speculative-plan`) -> verifies deterministic `.tar.gz` ignores `.git` & `.terraformignore` entries, streams `STX`/`ETX` logs, parses `+add / ~change / -destroy / ±replace` outputs, writes `$GITHUB_STEP_SUMMARY`, creates Check Run, and creates **1** PR comment containing `<!-- terroir-plan:workspace=acme/test-ws -->`.
   - Run 2 (PR #42, SHA `2222...`): re-runs Action -> asserts Fake GitHub REST API received a **`PATCH`** (not a second `POST`), leaving **exactly 1** updated comment on PR #42!
3. **Cancellation Hook (`dist/post.mjs`):** Starts a slow speculative plan, interrupts `index.mjs` while `status === "planning"`, invokes `actions/terroir-run/dist/post.mjs` with the recorded `GITHUB_STATE`, and asserts `RunDO` transitions to `canceled` (and verifies `GITHUB_STATE` contains **zero** `tfc_ci_` secret strings!).
4. **Main Branch Apply (`auto-approve: true` vs `auto-approve: false`):**
   - `auto-approve: true` with `ref: refs/heads/main` + `environment: production`: asserts plan -> `actions/apply` -> apply log streaming -> `outputs-json` exported with sensitive outputs masked to `null`.
   - `auto-approve: false` + `wait: false`: asserts run remains cleanly parked in `planned` (`is-confirmable: true`) and `post.mjs` does **not** cancel it.
   - Fork/PR JWT attempting `mode: apply`: asserts `403 Forbidden` (`apply_forbidden_on_pull_request_or_fork`) before any configuration version is created.

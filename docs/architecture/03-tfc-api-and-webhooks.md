# 03 — Terraform Cloud API (`tfe.v2`) & GitHub Inbound Webhooks

**Status:** v1.0 Engineering Design  
**Target Compatibility:** Stock HashiCorp Terraform `>1.17` (`cloud {}`), `hashicorp/go-tfe`, `hashicorp/terraform-provider-tfe`  
**Cross-References:** [04-workflows-runners-and-streaming.md](./04-workflows-runners-and-streaming.md) · [PRD v1.0](../product/prd-1.0.md) · [Compatibility Test Suites](../other-implementations/integration-test-suites.md) · [Cloudflare Primitives](../research/cloudflare-primitives.md)

---

## 1. Architectural Scope & Actor Ownership Model

This document specifies the external HTTP/JSON:API protocol layer (`/.well-known/terraform.json`, `/oauth/*`, `/api/v2/*`, `/signed/*`) and the GitHub inbound webhook engine (`/webhooks/github`). Every route maps deterministically onto `tfclone`'s **Noun-per-DO Actor Model** and storage tier boundaries:

```mermaid
flowchart TB
    subgraph Clients
        CLI["Terraform CLI (>1.17)<br/>cloud {} · terraform login"]
        TFE["hashicorp/tfe Provider<br/>& go-tfe SDK"]
        UI["TanStack Start Web UI"]
        GH["GitHub Webhooks<br/>(HMAC-SHA256)"]
    end

    subgraph Edge["Control-Plane Worker (workerd)"]
        MW["Auth & D1 Session Middleware<br/>(Bearer / Access JWT / Signed HMAC)"]
        JAPI["packages/tfe-protocol<br/>(JSON:API · ?include= · Pagination)"]
        WH["/webhooks/github Ingress<br/>(HMAC Verify · Size Cap)"]
    end

    subgraph D1Tier["D1 + Global Read Replication (Bounded Global Metadata)"]
        D1["D1 via env.DB.withSession(bookmark)<br/>Org · Users · Teams · RBAC · Token Hashes<br/>Directory Lookups (name -> DO ID)"]
    end

    subgraph DOTier["Noun-per-DO Actors (SQLite-backed Durable Objects)"]
        PROJ["ProjectDO<br/>(per Project)"]
        WS["WorkspaceDO<br/>(per Workspace)"]
        RUN["RunDO<br/>(per Run + Hot Logs)"]
        VSET["VariableSetDO<br/>(per Variable Set)"]
        REPO["RepoDO<br/>(per GitHub Repo)"]
        HUB["OrgHubDO<br/>(Hibernated WS Hub)"]
        AUDIT["AuditSinkDO<br/>(JSONL Batcher -> R2)"]
    end

    subgraph R2Tier["Cloudflare R2 (ALL Unbounded Append-Only & Blob Data)"]
        R2["Encrypted State · Plans · Config Tarballs<br/>Completed Logs + Line Indexes<br/>Webhook Archives · Audit JSONL"]
    end

    CLI & TFE & UI --> MW --> JAPI
    GH --> WH --> REPO
    MW --> D1
    JAPI --> D1
    JAPI --> PROJ & WS & RUN & VSET
    REPO --> WS
    REPO --> R2
    WS & RUN & PROJ & VSET --> HUB
    MW & WS & RUN & REPO --> AUDIT --> R2
    WS & RUN --> R2
```

### Non-Negotiable Storage & Consistency Invariants

1. **Noun-per-DO Ownership:**
   - **`ProjectDO`** (`prj-*`): Authoritative project settings, workspace membership, project-scoped variable set attachments, and cached project-level team permissions.
   - **`WorkspaceDO`** (`ws-*`): Single-threaded strong-consistency coordinator for workspace settings, locks (`transactionSync`), monotonic state `lineage`/`serial` CAS, state version metadata & outputs index, workspace-scoped variables, FIFO mutating run queue, run trigger subscriptions, and drift health.
   - **`RunDO`** (`run-*`): Authoritative state machine for a run, its plan, its apply, and its bound configuration version, plus hot SQLite chunked log streaming before archiving to R2.
   - **`VariableSetDO`** (`varset-*`): Authoritative variable set metadata, envelope-encrypted sensitive variables, and attached project/workspace IDs.
   - **`RepoDO`** (`owner/repo`): Per-repository GitHub webhook idempotency ledger, branch/path trigger routing table, commit status deduplication cache, and idempotent PR summary comment registry.
   - **`OrgHubDO`** (`org-hub`): Hibernated WebSocket fan-out hub pushing RBAC-filtered relational deltas to TanStack DB clients.
   - **`AuditSinkDO`** (`audit-sink`): In-memory + SQLite staging buffer flushing immutable append-only audit JSONL partitions to R2.
2. **Bounded Global Data in D1 with Read Replication Sessions:**
   - D1 stores **only** bounded organizational catalog & security metadata: organization config, users (`sub`), teams, IdP group mappings, 3-tier RBAC grants, SHA-256 API token hashes, OAuth client records, OIDC signing keys, and lightweight directory/lookup indexes (`(org, name) -> ws-*`, `(org, name) -> prj-*`, tag lookup index, trigger adjacency graph for global DAG cycle validation).
   - Every Worker request opens a **D1 Session** via `env.DB.withSession(bookmark)` rather than calling `env.DB.prepare()` directly:
     - **Mutating endpoints & read-after-write flows** pass `"first-primary"` (or the client's supplied `X-D1-Bookmark` / `tfclone_d1_bm` cookie) so writes hit the primary and subsequent reads in the same session see them sequentially.
     - **Read-only directory lookups** without a bookmark pass `"first-unconstrained"` to serve from the nearest global D1 read replica at sub-5ms latency.
     - Every API response emits `X-D1-Bookmark: <session.getBookmark()>` (and sets a `SameSite=Lax` cookie for Web UI calls) so multi-request Terraform CLI & `hashicorp/tfe` workflows (`POST /workspaces` -> immediate `GET /workspaces/:name`) achieve strict sequential read-your-writes consistency.
3. **Zero Unbounded Data in D1 (R2-Only Append-Only Rule):**
   - Audit logs, completed run logs + line indexes, raw GitHub webhook deliveries, state files, plan binaries, redacted JSON plan diffs, workdir archives, and configuration tarballs are written **exclusively to R2** — never D1.

---

## 2. Service Discovery, Handshake & CLI Login Protocol

### 2.1 Edge Path & Cloudflare Access Topology

All endpoints share one single-org hostname (`https://tf.<org>.internal`), with `cloudflare.config.ts` configuring `assets.runWorkerFirst` for `["/.well-known/*", "/api/*", "/oauth/*", "/signed/*", "/webhooks/*", "/ws/*"]`:

| Route Prefix | Cloudflare Access Policy | Worker Authentication |
| :--- | :--- | :--- |
| `/.well-known/terraform.json` | **Bypass** (Public) | None (static discovery JSON) |
| `/.well-known/openid-configuration`, `/.well-known/jwks.json` | **Bypass** (Public) | None (public OIDC JWKS) |
| `/oauth/authorize` | **Allow** (Org IdP + MFA) | Verify `Cf-Access-Jwt-Assertion` against `cdn-cgi/access/certs` JWKS |
| `/oauth/token` | **Bypass** | Single-use PKCE `code` + S256 `code_verifier` (no Bearer required) |
| `/api/v2/*` | **Bypass** | `Authorization: Bearer <token>` (User / Team / Org / `EXECUTOR_SERVICE`) **or** valid `Cf-Access-Jwt-Assertion` for SPA |
| `/signed/{sig}.{exp}/*` | **Bypass** | Stateless path-embedded HMAC-SHA256 signature + expiry verification |
| `/webhooks/github` | **Bypass** | Constant-time `X-Hub-Signature-256` HMAC-SHA256 verification |

*(Reminder: Because Static Assets are enabled on the Worker, `ctx.access` is `undefined`; authentication middleware ALWAYS validates `Cf-Access-Jwt-Assertion` directly against cached Access JWKS.)*

### 2.2 Remote Service Discovery (`GET /.well-known/terraform.json`)

Unauthenticated `GET /.well-known/terraform.json` returns HTTP `200 OK` with `Content-Type: application/json; charset=utf-8` and `Cache-Control: public, max-age=300`:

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

| Key | Purpose & Compatibility Requirement |
| :--- | :--- |
| `tfe.v2` | Baseline TFE API v2 discovery for Terraform CLI `cloud {}`, `go-tfe`, and `hashicorp/tfe`. |
| `tfe.v2.1` | Unlocks `-refresh=false`, `-refresh-only`, `-replace=ADDRESS`, and run-scoped `-var` variables in remote runs. |
| `tfe.v2.2` | Unlocks project-scoped `cloud.workspaces.project`, tag-based workspace selection (incl. Terraform 1.16+ uppercase key/value tags), and modern state version outputs. |
| `state.v2` | Unlocks `state.v2` locking and two-step state version uploads (`hosted-state-upload-url` / `hosted-json-state-upload-url`). |
| `login.v1` | Enables stock `terraform login <hostname>` via OAuth 2.0 Authorization Code + PKCE S256 loopback (`127.0.0.1:10000..10010`). |
| `modules.v1`, `providers.v1` | **Intentionally omitted in v1.0** (post-1.0 private registry). |

### 2.3 Ping & Required TFE Response Headers (`GET /api/v2/ping`)

`tfe.NewClient()` in `go-tfe` and the Terraform CLI send `GET /api/v2/ping` before every session to check reachability, negotiate API capabilities, and seed the client's rate limiter.

**Response:** `HTTP/1.1 204 No Content` (empty body) with headers:

```http
HTTP/1.1 204 No Content
TFP-API-Version: 2.10
TFP-AppName: Terraform Enterprise
X-TFE-Version: v202612-1
X-RateLimit-Limit: 300
X-RateLimit-Remaining: 300
X-RateLimit-Reset: 1
Cache-Control: no-store
```

**Header Rules (Applied by Middleware to ALL `/api/v2/*` Responses):**

| Header | Value | Why It Matters |
| :--- | :--- | :--- |
| `TFP-API-Version` | `2.10` (`>= 2.6`) | Parsed by `go-tfe` (`client.RemoteAPIVersion()`) and Terraform `>1.17` `cloud` backend. Versions `< 2.5` trigger legacy downgrades or errors on `-replace`/`-refresh-only`/projects. |
| `TFP-AppName` | `Terraform Enterprise` *(configurable via `TFP_APP_NAME`)* | Drives `go-tfe`'s `client.IsCloud()` (`"HCP Terraform"` / `"Terraform Cloud"`) vs `client.IsEnterprise()` (`"Terraform Enterprise"`). Setting `"Terraform Enterprise"` cleanly marks self-hosted mode so `go-tfe` skips HCP-SaaS-only billing/cloud checks while keeping full enterprise feature detection. |
| `X-TFE-Version` | `v202612-1` | Exposed by `client.RemoteTFEVersion()`; useful for provider diagnostics and integration test assertions. |
| `X-RateLimit-Limit` | `300` | `go-tfe` inspects this on `/api/v2/ping` to configure its internal client-side token bucket (defaulting to `30 req/s` when absent). Returning `300` avoids artificial client-side throttling during `hashicorp/tfe` parallel applies and CI test runs. |
| `Content-Type` | `application/vnd.api+json` | Mandatory on all JSON:API responses (including errors); binary transfers use `application/octet-stream`. |

### 2.4 `terraform login` PKCE Implementation (`/oauth/authorize` & `/oauth/token`)

1. **`GET /oauth/authorize`** (Access-protected):
   - Verifies `Cf-Access-Jwt-Assertion` JWT -> resolves `userId` (`sub`) in D1.
   - Validates `client_id === "terraform-cli"`, `response_type === "code"`, `code_challenge_method === "S256"` (**strictly rejects `"plain"`**), non-empty `code_challenge`, and `redirect_uri` matching `^http://(127\.0\.0\.1|localhost):(1000[0-9]|10010)/`.
   - Renders consent screen (Wireframe #10).
2. **`POST /oauth/authorize`** (Access-protected, CSRF-verified):
   - Rejects API-key-authenticated callers (`403`, API keys can never mint new tokens).
   - Stores single-use 32-byte random authorization `code` (SHA-256 hashed) in D1 `oauth_auth_codes` (`expires_at = now + 60s`, bound to `user_id`, `code_challenge`, `redirect_uri`), redirects `302` to `<redirect_uri>?code=...&state=...`.
3. **`POST /oauth/token`** (Access-bypassed, `application/x-www-form-urlencoded`, max body `8 KiB`):
   - Extracts `client_id` from **either** HTTP Basic Auth header **or** form body (Go's `golang.org/x/oauth2` sends Basic Auth first and falls back to body).
   - Atomically consumes code (`DELETE FROM oauth_auth_codes WHERE code_hash = ? AND expires_at > ? RETURNING *` via D1 `first-primary` session).
   - Computes `BASE64URL(SHA256(code_verifier))` and compares via `crypto.subtle.timingSafeEqual` against stored `code_challenge`.
   - Mints high-entropy user token `tfc_u_<base64url(32 bytes)>`, stores SHA-256 hash in D1 `api_tokens`, appends audit event to `AuditSinkDO`, returns `200 OK` `{ "access_token": "...", "token_type": "bearer" }`.

---

## 3. Complete `/api/v2/*` Endpoint Matrix

Every endpoint enforces centralized RBAC via `Authorizer.authorize(ctx, action, target)` with upward `ParentResolver` resolution (`StateVersion | Run | Plan | Apply | ConfigVersion | Variable -> Workspace -> Project -> Org`). On every Bearer token request, the token's granted scopes are dynamically intersected with the owning user/team's **current** permissions in D1 so demotions and revocations take effect instantaneously.

### 3.1 Organizations & Entitlement Sets

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v2/ping` | Edge Worker | None | Public | `204 No Content` + headers (§2.3). |
| `GET /api/v2/organizations` | D1 Session | `first-unconstrained` | Authenticated | Returns the single org record (filtered for member visibility). |
| `POST /api/v2/organizations` | D1 Session | `first-primary` | Org Owner | Single-org mode: idempotent bootstrap or test-mode org creation (`go-tfe` integration test compatibility flag `ALLOW_TEST_MULTI_ORG=true` in CI only). |
| `GET /api/v2/organizations/:org` | D1 Session | `first-unconstrained` | Org Member | Returns org attributes (`name`, `email`, `default-execution-mode`, `permissions`, `default-project` relationship). |
| `PATCH /api/v2/organizations/:org` | D1 Session | `first-primary` | Org Admin | `omitempty` PATCH semantics; updates org defaults + emits audit event. |
| `DELETE /api/v2/organizations/:org` | D1 Session | `first-primary` | Org Owner | Blocked in production single-org mode (`403`); enabled only under CI `ALLOW_TEST_MULTI_ORG`. |
| `GET /api/v2/organizations/:org/entitlement-set` | D1 Session | `first-unconstrained` | Org Member | Returns v1.0 feature capability flags (see below). |
| `GET /api/v2/organizations/:org/organization-memberships` | D1 Session | `first-unconstrained` | Org Admin / Member | Lists users belonging to the org (supports `filter[email]`, `include=user`). |
| `POST /api/v2/organizations/:org/organization-memberships` | D1 Session | `first-primary` | Org Admin | Pre-provisions user membership by email before first Access login. |
| `DELETE /api/v2/organization-memberships/:id` | D1 Session | `first-primary` | Org Admin | Removes membership & invalidates user tokens + pushes `OrgHubDO` revocation. |
| `GET /api/v2/organizations/:org/tags` | D1 Session | `first-unconstrained` | Org Member | Lists workspace tags across org (`q=`, pagination). |
| `GET /api/v2/organizations/:org/runs/queue` | D1 Session + `WorkspaceDO` | `first-unconstrained` | Org Member | Aggregates active/queued mutating runs (RBAC-filtered to readable workspaces). |
| `GET /api/v2/organizations/:org/capacity` | Worker / D1 | `first-unconstrained` | Org Member | Reports current concurrent runner containers vs configured account cap. |

**Entitlement Set Attributes (`type: "entitlement-sets"`, `id: "org-..."`):**
```json
{
  "operations": true,
  "private-module-registry": false,
  "sentinel": false,
  "run-tasks": false,
  "state-storage": true,
  "teams": true,
  "vcs-integrations": true,
  "usage-reporting": false,
  "user-limit": 0,
  "self-serve-billing": false,
  "audit-logging": true,
  "agents": false,
  "sso": true,
  "cost-estimation": false,
  "configuration-designer": false,
  "policy-enforcement": false,
  "assessments": true
}
```

### 3.2 Projects

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v2/organizations/:org/projects` | D1 Session | `first-unconstrained` | Filtered by Project Read | Supports `filter[names]=...`, `q=`, pagination; returns only projects user can read. |
| `POST /api/v2/organizations/:org/projects` | **`ProjectDO`** + D1 index | `first-primary` | Org `manage-projects` | Allocates `prj-<ulid>`, initializes `ProjectDO`, inserts directory row in D1, broadcasts to `OrgHubDO`, audits. |
| `GET /api/v2/projects/:id` | **`ProjectDO`** | Bookmark (for RBAC) | Project Read | Authoritative project attributes (`name`, `description`, `auto-destroy-activity-duration`), `include=organization`. |
| `PATCH /api/v2/projects/:id` | **`ProjectDO`** + D1 index | `first-primary` | Project Admin | Updates `ProjectDO` first, syncs `name` to D1 directory index, broadcasts to `OrgHubDO`. |
| `DELETE /api/v2/projects/:id` | **`ProjectDO`** + D1 index | `first-primary` | Project Admin | Fails `422` if project still contains workspaces or is the org's default project. |
| `POST /api/v2/projects/:id/relationships/workspaces` | **`ProjectDO`** + **`WorkspaceDO`** + D1 | `first-primary` | Source & Dest Project Admin | Moves workspaces between projects; updates `WorkspaceDO.projectId`, old/new `ProjectDO`, and D1 directory. |

### 3.3 Workspaces, Settings, Tags & Locking

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v2/organizations/:org/workspaces` | D1 Session | `first-unconstrained` | Filtered by Workspace Read | Supports `search[name]`, `search[wildcard-name]`, `search[tags]`, `search[exclude-tags]`, `filter[project][id]`, `include=organization,project,current_run,current_state_version`. Preserves uppercase key/value tag matching (Terraform `>=1.16`). |
| `POST /api/v2/organizations/:org/workspaces` | **`WorkspaceDO`** + **`ProjectDO`** + D1 | `first-primary` | Project `create_workspaces` | Allocates `ws-<ulid>`, enforces unique `(org, name)` in D1, initializes `WorkspaceDO`, registers with `ProjectDO` and (if `vcs-repo` set) `RepoDO`. |
| `GET /api/v2/organizations/:org/workspaces/:name` | D1 lookup -> **`WorkspaceDO`** | Bookmark | Workspace Read | Resolves `(org, name) -> ws-*` in D1, then reads authoritative state (lock, current run, drift, settings) from `WorkspaceDO`. |
| `GET /api/v2/workspaces/:id` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Full workspace resource including `locked`, `permissions`, `actions`, `terraform-version`, `execution-mode`, `auto-apply`, `speculative-enabled`, `working-directory`, `trigger-prefixes`, `trigger-patterns`, `vcs-repo`, `global-remote-state`, `assessments-enabled`. |
| `PATCH /api/v2/workspaces/:id` & `PATCH /api/v2/organizations/:org/workspaces/:name` | **`WorkspaceDO`** + D1 + **`RepoDO`** | `first-primary` | Workspace Write/Admin | Strict `omitempty` PATCH. Supports `tfe_workspace_settings` fields (`execution-mode`, `global-remote-state`). Syncs VCS binding changes to `RepoDO` and catalog fields to D1. |
| `DELETE /api/v2/workspaces/:id` & `POST /api/v2/workspaces/:id/actions/safe-delete` | **`WorkspaceDO`** + **`ProjectDO`** + **`RepoDO`** + D1 | `first-primary` | Workspace Admin | `safe-delete` refuses (`409`) if workspace has non-empty resources in current state or active runs. Deregisters from `RepoDO`/`ProjectDO`/D1. |
| `GET /api/v2/workspaces/:id/relationships/tags` & `POST`/`DELETE` | **`WorkspaceDO`** + D1 tag index | `first-primary` | Workspace Read / Write | Legacy flat tag relationships. |
| `GET` / `PATCH /api/v2/workspaces/:id/tag-bindings` | **`WorkspaceDO`** + D1 tag index | `first-primary` | Workspace Read / Write | Key/value tag bindings (`key`, `value`), preserving uppercase characters required by Terraform `1.16+`. |
| `GET` / `POST` / `DELETE /api/v2/workspaces/:id/relationships/remote-state-consumers` | **`WorkspaceDO`** | `first-primary` | Workspace Read / Admin | Explicit consumer workspace allowlist for `data.tfe_outputs` / `ephemeral.tfe_outputs` when `global-remote-state = false`. |
| `POST /api/v2/workspaces/:id/actions/lock` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace `lock_unlock` | Synchronous `transactionSync()`. Body `{ "reason"?: string }`. Returns `409 Conflict` with exact `go-tfe` error wording if already locked (`"Workspace already locked by ..."`). Sets polymorphic `locked-by` to `{ type: "users", id: actorId }`. Audits to `AuditSinkDO`. |
| `POST /api/v2/workspaces/:id/actions/unlock` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace `lock_unlock` | Releases lock ONLY if held by a user (or caller owns lock); returns `409` if locked by an active run (`"Workspace is locked by run run-..."`). If unlocked and mutating runs are queued, immediately wakes head run via Workflow event. |
| `POST /api/v2/workspaces/:id/actions/force-unlock` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Admin / `force_unlock` | Refuses (`409`) if a non-speculative run is actively executing a container phase (operator must force-cancel the run first). Otherwise forcibly clears lock, records mandatory audit entry with reason in `AuditSinkDO`, and advances queue. |

### 3.4 Configuration Versions, Runs, Plans & Applies

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/v2/workspaces/:id/configuration-versions` | **`WorkspaceDO`** + **`RunDO`** (staged `cv-*`) | Bookmark (RBAC) | Workspace `plan` (if `speculative: true`) or `write` | Creates `cv-<ulid>` (`status: "pending"`), returns signed `upload-url: https://<host>/signed/{sig}.{exp}/configuration-versions/:cv_id/upload`. |
| `GET /api/v2/workspaces/:id/configuration-versions` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Paginated list of recent configuration versions for workspace. |
| `GET /api/v2/configuration-versions/:id` | **`WorkspaceDO`** / **`RunDO`** | Bookmark (RBAC) | Workspace Read | Returns `status` (`pending` -> `uploaded` -> `archived` / `errored`), `speculative`, `auto-queue-runs`, `source`, `error-message`. |
| `PUT /signed/{sig}.{exp}/configuration-versions/:id/upload` | Worker -> **R2** -> **`WorkspaceDO`** | None (HMAC) | Signed URL | Streams raw `.tar.gz` zero-copy directly to R2 with native SSE-C (`env.ARTIFACTS_BUCKET.put(key, boundedStream, { ssecKey })`, `250 MiB` hard stream cap -> `413`). Marks `cv-*` `uploaded` in `WorkspaceDO`; if `auto-queue-runs: true`, auto-creates run. |
| `GET /signed/{sig}.{exp}/configuration-versions/:id/download` | Worker <- **R2** | None (HMAC) | Signed URL (`EXECUTOR_SERVICE`) | Zero-copy streams `.tar.gz` via `env.ARTIFACTS_BUCKET.get(key, { ssecKey })` (`new Response(obj.body)`) to `RunnerDO` (or authorized download). |
| `POST /api/v2/runs` | **`WorkspaceDO`** + **`RunDO`** + `RunWorkflow` | Bookmark (RBAC) | `plan` (speculative) / `write` (normal) / `approve_job` (if `auto-apply: true`) / `destroy_job` (if `is-destroy: true`) | Enforces VCS branch policy (blocks non-speculative CLI applies on VCS-bound workspaces if `restrict_apply_to_configured_branch` enabled). Allocates `run-*`, `plan-*`, `apply-*`, initializes **`RunDO`**, registers in `WorkspaceDO`, starts `RunWorkflow`. Supports `plan-only`, `is-destroy`, `refresh`, `refresh-only`, `minimal-refresh` (1.17+), `save-plan`, `allow-empty-apply`, `target-addrs`, `replace-addrs`, `variables`, `message`. |
| `GET /api/v2/runs/:id` | **`RunDO`** | Bookmark (RBAC) | Workspace Read | Authoritative run state, `actions` (`is-confirmable`, `is-discardable`, `is-cancelable`, `is-force-cancelable`), `permissions`, `status-timestamps`. Supports `?include=workspace,plan,apply,configuration_version,created_by`. |
| `GET /api/v2/workspaces/:id/runs` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Paginated run history; supports `filter[status]`, `filter[operation]`, `search[commit]`, `search[user]`, `include=plan,apply,configuration_version`. |
| `GET /api/v2/runs/:id/run-events` | **`RunDO`** | Bookmark (RBAC) | Workspace Read | Ordered run transition events (`created`, `plan_queued`, `planning`, `planned`, `confirmed`, `applying`, `applied`, etc.) stored in `RunDO` SQLite. |
| `POST /api/v2/runs/:id/actions/apply` | **`RunDO`** + `RunWorkflow` | Bookmark (RBAC) | Workspace `apply` (`approve_job`) | Validates run is `planned` & `is-confirmable: true` (and not speculative). Records approver & comment in `RunDO`, sends `workflow.sendEvent({ type: "run_decision", payload: { action: "confirm", ... } })`, audits to `AuditSinkDO`. Returns `202 Accepted`. |
| `POST /api/v2/runs/:id/actions/discard` | **`RunDO`** + `RunWorkflow` | Bookmark (RBAC) | Workspace `apply` or run creator | Sends `run_decision` `{ action: "discard" }` to `RunWorkflow`. Returns `202 Accepted`. |
| `POST /api/v2/runs/:id/actions/cancel` | **`RunDO`** + **`RunnerDO`** + `RunWorkflow` | Bookmark (RBAC) | Workspace `write` / `apply` | Graceful cancel: if waiting on queue/approval, sends `{ action: "cancel" }` event; if executing in `RunnerDO`, sends `SIGINT` via `POST http://container/cancel`. |
| `POST /api/v2/runs/:id/actions/force-cancel` | **`RunnerDO`** + `RunWorkflow` + **`WorkspaceDO`** + **`RunDO`** | Bookmark (RBAC) | Workspace Admin | Executes the 4-phase Force-Cancel Orchestration ([Doc 04 §5](./04-workflows-runners-and-streaming.md#5-explicit-force-cancel-orchestration)). Audits to `AuditSinkDO`. |
| `GET /api/v2/plans/:id` | **`RunDO`** | Bookmark (RBAC) | Workspace Read | Returns plan `status`, `has-changes`, `resource-additions`, `resource-changes`, `resource-destructions`, `resource-imports`, `log-read-url` (`/signed/{sig}.{exp}/plans/:id/logs`). Applies confirmation checkpoint guard (§5.2). |
| `GET /api/v2/plans/:id/json-output` & `/json-output-redacted` | **`RunDO`** -> **R2** | Bookmark (RBAC) | Workspace Read | Streams redacted Terraform plan JSON from R2 (`307` to signed decrypt-stream URL or direct `application/json` stream). Raw unredacted plan binary is never returned to browsers. |
| `GET /api/v2/applies/:id` | **`RunDO`** | Bookmark (RBAC) | Workspace Read | Returns apply `status`, `resource-additions`, `resource-changes`, `resource-destructions`, `resource-imports`, `log-read-url` (`/signed/{sig}.{exp}/applies/:id/logs`). |
| `GET /signed/{sig}.{exp}/plans/:id/logs` & `/applies/:id/logs` | **`RunDO`** (hot) or **R2** (cold) | None (HMAC) | Signed URL | `STX`/`ETX` framed byte-offset stream tolerating `?offset=&limit=` (§5.1–§5.2). |

*(ID routing note: `plan-<runSuffix>`, `apply-<runSuffix>`, and run-bound `cv-*` embed or map deterministically to their parent `run-<runSuffix>` — e.g. `plan-01JXYZ...` routes directly to `env.RUN_DO.getByName("run-01JXYZ...")` with zero D1 lookup! Standalone pre-run `cv-*` objects record their `workspaceId` in a compact prefix or D1 mapping until bound to a `run-*`.)*

### 3.5 State Versions & State Version Outputs

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/v2/workspaces/:id/state-versions` | **`WorkspaceDO`** + **R2** | Bookmark (RBAC) | Workspace `manage_state` / `write` | Supports **both** inline base64 `state` AND **two-step upload** (when `state` is omitted, creates `status: "pending"` state version and returns `hosted-state-upload-url` + `hosted-json-state-upload-url` under `/signed/{sig}.{exp}/...`). Verifies lock ownership (`md5`, `lineage`, `serial > current_serial`, or `-force` with admin flag). |
| `PUT /signed/{sig}.{exp}/state-versions/:sv_id/upload` | Worker -> **R2** -> **`WorkspaceDO`** | None (HMAC) | Signed URL | Two-step upload step 2: streams raw `.tfstate` JSON verbatim (preserving all Terraform `1.12+` resource identity fields — NEVER re-serializing JSON or wrapping in custom binary framing!) zero-copy to R2 using **R2 native SSE-C** (`env.STATE_BUCKET.put(key, boundedStream, { ssecKey, onlyIf: { etagDoesNotMatch: "*" } })` with `ssecKey` from Cloudflare Secrets Store), computes SHA-256 & MD5, then commits `finalized` + extracted outputs atomically in `WorkspaceDO.transactionSync()`. On CAS failure, deletes R2 orphan or stages into `staged_recovery_states`. |
| `PUT /signed/{sig}.{exp}/state-versions/:sv_id/json-upload` | Worker -> **R2** -> **`WorkspaceDO`** | None (HMAC) | Signed URL | Optional two-step `hosted-json-state-upload-url` (`terraform show -json` format) stored zero-copy in R2 with native SSE-C for state explorer. |
| `GET /api/v2/workspaces/:id/current-state-version` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Returns `404` if workspace has no finalized state yet. Supports `?include=outputs,run,created_by`. Returns `hosted-state-download-url: https://<host>/api/v2/state-versions/:sv_id/download`. |
| `GET /api/v2/state-versions` | D1 lookup -> **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Requires `filter[organization][name]` and `filter[workspace][name]`; lists paginated finalized state versions. |
| `GET /api/v2/state-versions/:id` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Returns state version metadata (`serial`, `lineage`, `size`, `status`, `resources-processed`, `hosted-state-download-url`, `hosted-json-state-download-url`, `kek-id`). |
| `GET /api/v2/state-versions/:id/download` | **`WorkspaceDO`** -> **`AuditSinkDO`** -> `307` | Bookmark (RBAC) | Workspace `state:download` (Read State Versions) | **Audits download BEFORE signing**, then returns **`307 Temporary Redirect`** (`Cache-Control: no-store`) to a **60-second** signed zero-copy stream URL on a distinct auth-stripped origin (`https://downloads.<host>/signed/{sig}.{exp}/state-versions/:sv_id/raw`) so Go's `net/http` automatically strips the `Authorization: Bearer` header while the Worker serves `new Response(obj.body)` directly from `env.STATE_BUCKET.get(key, { ssecKey })` (§5.2). |
| `GET /api/v2/workspaces/:id/current-state-version-outputs` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read OR authorized `remote-state-consumer` | **Returns ALL outputs on page 1** (CLI only reads page 1!). Masks `value: null` when `sensitive: true` unless caller holds `state:read-outputs-sensitive` (or fetches individual output endpoint). |
| `GET /api/v2/state-versions/:id/outputs` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read / Consumer | Lists outputs for a specific state version. |
| `GET /api/v2/state-version-outputs/:id` | **`WorkspaceDO`** + **`AuditSinkDO`** | Bookmark (RBAC) | Workspace `state:download` | Reveals exact output value (including `sensitive: true` for `data.tfe_outputs` / `ephemeral.tfe_outputs`), emitting an audit event to `AuditSinkDO`. |

#### Internal Runner `backend "http"` State Endpoints (Option 2 Execution Path)

During remote runs, stock `terraform` inside the ephemeral `RunnerDO` container uses its built-in **`backend "http"`** (injected via `_tfclone_backend_override.tf.json`, see [Doc 04 §3.3](./04-workflows-runners-and-streaming.md#33-native-backend-http-execution--zero-ambient-credentials)) authenticated strictly by the scoped per-phase `EXECUTOR_SERVICE` token (`Authorization: Bearer <tfc_exec_token>`). Zero R2 credentials or SSE-C keys ever enter the container:

| Method & Path | Owning Actor / Store | Auth Scope | Behavior |
| :--- | :--- | :--- | :--- |
| `GET /internal/tf-http-backend/v1/workspaces/:wsId/state` | **`WorkspaceDO`** -> **R2 (`ssecKey`)** | `EXECUTOR_SERVICE` (`plan \| apply \| drift`) | Fetches current state pointer from `WorkspaceDO` and returns zero-copy `new Response(obj.body)` via `env.STATE_BUCKET.get(key, { ssecKey })` (`204` if empty state). |
| `POST /internal/tf-http-backend/v1/workspaces/:wsId/state?ID=<lockId>` | **`WorkspaceDO`** -> **R2 (`ssecKey`)** + **`OrgHubDO`** + **`AuditSinkDO`** | `EXECUTOR_SERVICE` (**`apply` phase ONLY**; `403` for `plan`/`drift`) | Handles stock Terraform's **mid-apply incremental state checkpoints** and final state writes natively. Verifies lock ownership & monotonic `serial`/`lineage`, writes immutable raw `.tfstate` JSON to R2 with native SSE-C (`env.STATE_BUCKET.put(key, stream, { ssecKey, onlyIf: { etagDoesNotMatch: "*" } })`), commits `serial` atomically in `WorkspaceDO.transactionSync()`, broadcasts real-time serial/lock progress to `OrgHubDO` -> TanStack DB, and emits an audit event to `AuditSinkDO` -> R2. |
| `POST /internal/tf-http-backend/v1/workspaces/:wsId/lock` | **`WorkspaceDO`** | `EXECUTOR_SERVICE` (`apply` or locking `plan`) | Integrates stock Terraform's `lock_method = "POST"` with `WorkspaceDO`'s authoritative lock state machine (`transactionSync()`), validating run ownership (returning `423 Locked` with Terraform lock JSON on conflict). |
| `DELETE /internal/tf-http-backend/v1/workspaces/:wsId/unlock` | **`WorkspaceDO`** | `EXECUTOR_SERVICE` | Releases the runner's HTTP backend sub-lock cleanly (`unlock_method = "DELETE"`) while preserving the outer run queue lease until `RunWorkflow` finalizes. |

### 3.6 Variables & Variable Sets

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v2/workspaces/:id/vars` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Lists workspace variables; `value` is ALWAYS `null` when `sensitive: true`. |
| `POST /api/v2/workspaces/:id/vars` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace `manage_variables` | Creates `var-<ulid>` (`category: "terraform" \| "env"`, `hcl`, `sensitive`). Sensitive values envelope-encrypted with per-var 256-bit DEK wrapped by active Secrets Store KEK + AAD `var:<wsId>:<varId>`. |
| `PATCH` / `DELETE /api/v2/workspaces/:id/vars/:var_id` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace `manage_variables` | `omitempty` PATCH: omitting `value` on a sensitive var preserves existing ciphertext; toggling `sensitive: false -> true` encrypts in place; `true -> false` is rejected (`422`) unless a new value is supplied (matching TFC). |
| `GET /api/v2/workspaces/:id/all-vars` | **`WorkspaceDO`** + **`VariableSetDO`**s | Bookmark (RBAC) | Workspace Read | Effective merged view (`Global < Project < Workspace Set < Workspace`) with provenance metadata for UI Precedence Inspector & CLI inspection (sensitive values always redacted to `null`). |
| `GET /api/v2/vars` | D1 lookup -> **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Legacy filter endpoint (`filter[organization][name]`, `filter[workspace][name]`) used by `go-tfe`. |
| `GET /api/v2/organizations/:org/varsets` | D1 Session + **`VariableSetDO`**s | `first-unconstrained` | Org Member (filtered) | Lists variable sets; supports `q=`, `include=vars,workspaces,projects`. |
| `POST /api/v2/organizations/:org/varsets` | **`VariableSetDO`** + D1 index | `first-primary` | Org/Project `manage_varsets` | Allocates `varset-<ulid>`, initializes `VariableSetDO` (`name`, `description`, `global`, `priority`), registers in D1 index. |
| `GET` / `PATCH` / `DELETE /api/v2/varsets/:id` | **`VariableSetDO`** + D1 index | `first-primary` | Varset Admin | Authoritative CRUD on `VariableSetDO`. Deleting cleans up project/workspace attachment pointers. |
| `GET` / `POST` / `PATCH` / `DELETE /api/v2/varsets/:id/relationships/vars(/:var_id)` | **`VariableSetDO`** | Bookmark (RBAC) | Varset Admin | Sensitive vars envelope-encrypted with AAD `varset:<varsetId>:<varId>`. |
| `POST` / `DELETE /api/v2/varsets/:id/relationships/workspaces` | **`VariableSetDO`** + **`WorkspaceDO`** + D1 | `first-primary` | Varset Admin + Workspace `manage_variables` | Attaches/detaches workspaces (`tfe_workspace_variable_set`). |
| `POST` / `DELETE /api/v2/varsets/:id/relationships/projects` | **`VariableSetDO`** + **`ProjectDO`** + D1 | `first-primary` | Varset Admin + Project Admin | Attaches/detaches projects (`tfe_project_variable_set`). |

### 3.7 Run Triggers (DAG-Validated & State-Delta Guarded)

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v2/workspaces/:id/run-triggers` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Requires `filter[run-trigger][type]=inbound` or `outbound`; supports `include=workspace,sourceable`. |
| `POST /api/v2/workspaces/:id/run-triggers` | D1 DAG Guard + **`WorkspaceDO`** (dest & src) | `first-primary` | **Asymmetric:** `manage` on destination AND `read` on source | Enforces: (1) same-org invariant, (2) no self-trigger (`source_id !== dest_id`), (3) **full-graph DFS cycle detection** over `run_trigger_edges` in D1 including **disabled** edges so dormant cycles cannot be activated later (`422` on cycle). Commits edge in D1 + registers in both `WorkspaceDO`s. |
| `GET /api/v2/run-triggers/:id` | **`WorkspaceDO`** | Bookmark (RBAC) | Workspace Read | Returns trigger metadata (`workspace` + `sourceable` relationships). |
| `DELETE /api/v2/run-triggers/:id` | D1 + **`WorkspaceDO`** (dest & src) | `first-primary` | `manage` on destination only | Removes edge cleanly from D1 and both `WorkspaceDO`s. |

**State-Delta Firing Guard:** When an upstream workspace's run reaches `applied`, `RunWorkflow` checks `applyResult.stateDelta === true` (i.e., `newSerial > prevSerial && newMd5 !== prevMd5`). Speculative plans, refresh-only drift checks, failed applies, and zero-change applies **never** fire downstream Run Triggers.

### 3.8 Teams, Project/Workspace Access, Tokens, OAuth/VCS & Assessment Results

| Method & Path | Owning Actor / Store | D1 Session Mode | RBAC Action | Implementation Notes |
| :--- | :--- | :--- | :--- | :--- |
| `GET` / `POST /api/v2/organizations/:org/teams`, `GET` / `PATCH` / `DELETE /api/v2/teams/:id` | D1 Session | `first-primary` on writes | Org Admin | Supports `tfe_team`, org-level `organization-access` flags, and `sso-team-id` (Cloudflare Access / IdP group mapping). |
| `POST` / `DELETE /api/v2/teams/:id/relationships/users` | D1 Session | `first-primary` | Org Admin | Manages manual team memberships alongside IdP group sync. |
| `GET` / `POST /api/v2/team-projects`, `GET` / `PATCH` / `DELETE /api/v2/team-projects/:id` | D1 Session -> **`ProjectDO`** + **`OrgHubDO`** | `first-primary` | Org/Project Admin | Supports `filter[project][id]`, presets (`read`, `write`, `maintain`, `admin`) and `custom` granular flags (`tfe_team_project_access`). Immediately broadcasts RBAC revocation tombstones via `OrgHubDO`. |
| `GET` / `POST /api/v2/team-workspaces`, `GET` / `PATCH` / `DELETE /api/v2/team-workspaces/:id` | D1 Session -> **`WorkspaceDO`** + **`OrgHubDO`** | `first-primary` | Workspace Admin | Supports `filter[workspace][id]`, presets (`read`, `plan`, `write`, `admin`) and `custom` flags (`tfe_team_access`). |
| `GET /api/v2/account/details` | D1 Session | `first-unconstrained` | Authenticated | Returns current user identity (`id`, `username`, `email`, `is-service-account`). |
| `GET` / `POST /api/v2/users/:id/authentication-tokens`, `GET` / `POST /api/v2/teams/:id/authentication-tokens` (+ legacy `/teams/:id/authentication-token`), `GET` / `POST` / `DELETE /api/v2/organizations/:org/authentication-token`, `DELETE /api/v2/authentication-tokens/:id` | D1 Session + **`AuditSinkDO`** | `first-primary` | Self / Team Admin / Org Owner | Stores only SHA-256 hash; plaintext returned once on creation. API tokens cannot mint new API tokens (`403`). Supports `expired-at` & `description`. |
| `GET` / `POST /api/v2/organizations/:org/oauth-clients`, `GET` / `DELETE /api/v2/oauth-clients/:id`, `GET /api/v2/oauth-clients/:id/oauth-tokens`, `GET` / `PATCH /api/v2/oauth-tokens/:id` | D1 Session + **`RepoDO`** | `first-primary` | Org Admin | Envelope-encrypts GitHub OAuth / App installation tokens in D1 (`service-provider: "github"`). Supports `tfe_oauth_client`. |
| `GET /api/v2/workspaces/:id/current-assessment-result`, `GET /api/v2/assessment-results/:id`, `GET /api/v2/assessment-results/:id/{json-output,json-schema,log-output}` | **`WorkspaceDO`** + **`RunDO`** + **R2** | Bookmark (RBAC) | Workspace Read | Exposes latest drift assessment (`drifted`, `succeeded`, `error-msg`, `created-at`, redacted JSON plan & logs from R2) matching `go-tfe` `AssessmentResults`. |

---

## 4. Composable JSON:API Engine (`packages/tfe-protocol`)

To guarantee bug-free conformance with `hashicorp/jsonapi` (used inside `go-tfe`, Terraform CLI, and `hashicorp/terraform-provider-tfe`), all `/api/v2/*` serialization, deserialization, sideloading, pagination, and error formatting live in a zero-framework-coupling package: **`packages/tfe-protocol`**.

### 4.1 Typed Prefixed IDs & Wire Primitives

```typescript
// packages/tfe-protocol/src/ids.ts
export const ID_PREFIXES = {
  organization: "org",
  project: "prj",
  workspace: "ws",
  run: "run",
  plan: "plan",
  apply: "apply",
  configVersion: "cv",
  stateVersion: "sv",
  stateVersionOutput: "wsout",
  variable: "var",
  variableSet: "varset",
  runTrigger: "rt",
  team: "team",
  teamWorkspace: "tws",
  teamProject: "tprj",
  oauthClient: "oc",
  oauthToken: "ot",
  authToken: "at",
  assessmentResult: "asmt",
} as const;

export type ResourceKind = keyof typeof ID_PREFIXES;
export type PrefixedId<K extends ResourceKind> = `${(typeof ID_PREFIXES)[K]}-${string}`;

/** Deterministic RunDO routing for run-owned child resources (plan-*, apply-*) */
export function runIdFromPhaseId(phaseId: PrefixedId<"plan"> | PrefixedId<"apply">): PrefixedId<"run"> {
  const suffix = phaseId.slice(phaseId.indexOf("-") + 1);
  return `run-${suffix}` as PrefixedId<"run">;
}
```

### 4.2 Recursive `?include=` Sideloading Engine

`hashicorp/go-tfe` frequently sends comma-separated and dot-nested includes (e.g., `GET /api/v2/runs/:id?include=workspace.organization,plan,apply,configuration_version.ingress_attributes`). If an include is requested, the server **must** populate **both** `data.relationships.<rel>.data` **and** top-level `included: [...]`.

```typescript
// packages/tfe-protocol/src/includer.ts
export interface JsonApiResource {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, JsonApiRelationship>;
  links?: Record<string, string>;
}

export interface JsonApiRelationship {
  data?: JsonApiIdentifier | JsonApiIdentifier[] | null;
  links?: Record<string, string>;
}

export interface JsonApiIdentifier {
  id: string;
  type: string;
}

export type IncludeResolverFn<Ctx> = (
  ctx: Ctx,
  parent: JsonApiResource,
) => Promise<JsonApiResource | JsonApiResource[] | null>;

/**
 * Registry keyed by `${parentType}.${relationshipName}` -> loader callback.
 * Resolves arbitrary dot-nested paths (`a.b.c`) breadth-first with batching,
 * deduplication by `${type}:${id}`, and cycle/depth protection (max depth 4).
 */
export class JsonApiIncluder<Ctx> {
  private resolvers = new Map<string, IncludeResolverFn<Ctx>>();

  register(parentType: string, relation: string, fn: IncludeResolverFn<Ctx>): void {
    this.resolvers.set(`${parentType}.${relation}`, fn);
  }

  async resolve(
    ctx: Ctx,
    roots: JsonApiResource[],
    rawIncludeParam: string | null,
  ): Promise<JsonApiResource[]> {
    if (!rawIncludeParam) return [];
    // Parse paths: "workspace.organization,current_run.plan" -> [["workspace","organization"], ...]
    // Normalize underscores & hyphens (go-tfe uses both "configuration_version" and "configuration-version")
    const paths = parseIncludePaths(rawIncludeParam, /* maxDepth */ 4);
    const seen = new Map<string, JsonApiResource>();
    for (const root of roots) seen.set(`${root.type}:${root.id}`, root);

    const included: JsonApiResource[] = [];

    for (const segments of paths) {
      let frontier = roots;
      for (const seg of segments) {
        const nextFrontier: JsonApiResource[] = [];
        await Promise.all(
          frontier.map(async (parent) => {
            const relKey = normalizeRelation(seg); // kebab-case wire key
            const resolver =
              this.resolvers.get(`${parent.type}.${relKey}`) ??
              this.resolvers.get(`${parent.type}.${seg}`);
            if (!resolver) return;
            const resolved = await resolver(ctx, parent);
            if (!resolved) return;
            const items = Array.isArray(resolved) ? resolved : [resolved];

            // Ensure parent.relationships[relKey].data is hydrated
            parent.relationships ??= {};
            parent.relationships[relKey] = {
              ...parent.relationships[relKey],
              data: Array.isArray(resolved)
                ? items.map((r) => ({ id: r.id, type: r.type }))
                : { id: items[0].id, type: items[0].type },
            };

            for (const item of items) {
              const key = `${item.type}:${item.id}`;
              if (!seen.has(key)) {
                seen.set(key, item);
                included.push(item);
              }
              nextFrontier.push(item);
            }
          }),
        );
        frontier = nextFrontier;
        if (frontier.length === 0) break;
      }
    }
    return included;
  }
}
```

**Polymorphic Relationship Handling:** For relationships like `workspaces.relationships.locked-by`, the serializer explicitly emits `{ "data": { "type": "runs", "id": "run-..." } }` or `{ "data": { "type": "users", "id": "user-..." } }` (or `{ "data": null }` when unlocked), matching `hashicorp/jsonapi`'s `polyrelation` tag.

### 4.3 Pagination Contract

- **Query parameters:** `page[number]` (1-indexed integer, default `1`, min `1`), `page[size]` (integer, default `20`, max `100`).
- **Response `meta.pagination` (strict kebab-case keys):**

```json
{
  "data": [ ... ],
  "included": [ ... ],
  "links": {
    "self": "/api/v2/organizations/acme/workspaces?page%5Bnumber%5D=2&page%5Bsize%5D=20",
    "first": "/api/v2/organizations/acme/workspaces?page%5Bnumber%5D=1&page%5Bsize%5D=20",
    "prev": "/api/v2/organizations/acme/workspaces?page%5Bnumber%5D=1&page%5Bsize%5D=20",
    "next": "/api/v2/organizations/acme/workspaces?page%5Bnumber%5D=3&page%5Bsize%5D=20",
    "last": "/api/v2/organizations/acme/workspaces?page%5Bnumber%5D=3&page%5Bsize%5D=20"
  },
  "meta": {
    "pagination": {
      "current-page": 2,
      "prev-page": 1,
      "next-page": 3,
      "total-pages": 3,
      "total-count": 55
    }
  }
}
```

### 4.4 `omitempty` PATCH Semantics

`hashicorp/jsonapi` serializes Go `PATCH` request structs with `omitempty`, omitting untouched pointer fields while explicitly sending `null` to clear nullable fields. Our PATCH decoder enforces a strict tri-state model:

```typescript
// packages/tfe-protocol/src/patch.ts
export type PatchValue<T> =
  | { readonly kind: "omitted" }
  | { readonly kind: "null" }
  | { readonly kind: "value"; readonly value: T };

export function readPatchField<T>(
  attrs: Record<string, unknown>,
  key: string,
  validate: (raw: unknown) => T,
): PatchValue<T> {
  if (!Object.prototype.hasOwnProperty.call(attrs, key)) {
    return { kind: "omitted" };
  }
  const raw = attrs[key];
  if (raw === null) {
    return { kind: "null" };
  }
  return { kind: "value", value: validate(raw) };
}
```

- `omitted` -> preserve existing column/field untouched.
- `null` -> clear field if nullable (e.g., `working-directory`, `vcs-repo`, `description`); reject with `422 Unprocessable Entity` if non-nullable.
- `value` -> validate and update.

### 4.5 JSON:API Error Envelopes

All non-2xx `/api/v2/*` responses return `Content-Type: application/vnd.api+json` and:

```json
{
  "errors": [
    {
      "status": "422",
      "title": "unprocessable entity",
      "detail": "Name has already been taken",
      "source": {
        "pointer": "/data/attributes/name"
      }
    }
  ]
}
```

| HTTP Status | `go-tfe` Mapping | Standard `tfclone` Usage |
| :--- | :--- | :--- |
| `400 Bad Request` | Generic error | Malformed JSON:API envelope or missing `data.type` |
| `401 Unauthorized` | `ErrUnauthorized` | Missing, malformed, expired, or revoked Bearer token / Access JWT |
| `403 Forbidden` | Generic `403` error | Authenticated actor lacks RBAC permission for resource/action (strictly distinct from `401`!) |
| `404 Not Found` | `ErrResourceNotFound` | Unknown resource ID, brand-new workspace `current-state-version`, or hidden resource |
| `409 Conflict` | Lock / conflict error | Workspace already locked, state `serial`/`lineage` mismatch, stale saved plan (`SAVED_PLAN_STALE`), `safe-delete` with non-empty state |
| `410 Gone` | Expired link error | Expired post-completion `log-read-url` |
| `413 Payload Too Large` | Size error | Config tarball `>250 MiB` or state upload `>32 MiB` |
| `422 Unprocessable Entity` | Validation error | Invalid field, duplicate name, DAG cycle in Run Trigger, clearing non-nullable field |
| `429 Too Many Requests` | Auto-retried by `go-tfe` | Rate limit exceeded (includes `Retry-After`) |
| `503 Service Unavailable` | Auto-retried by `go-tfe` | Transient upstream/JWKS unavailability (includes `Retry-After`) |

---

## 5. Dual `/signed/{sig.exp}/` HMAC Router & Terraform `>1.17` Wire Quirks

### 5.1 Dual-Mounted Signed URL Router

`go-tfe` strips `Authorization: Bearer` headers on artifact uploads, state downloads, and log reads, and **rewrites query parameters** (`?offset=0&limit=65536`) on every `log-read-url` poll. Mounting transfer/log handlers on a dual router solves this cleanly:

```
Authenticated route:  /api/v2/plans/:plan_id/logs           (Bearer token / RBAC checked)
Signed capability:    /signed/{sig}.{exp}/plans/:plan_id/logs?offset=0&limit=65536
```

**Signing & Verification Contract (`packages/tfe-protocol/src/signed-url.ts`):**
- **Signing Key:** Derived via `HKDF-SHA256(activeSecretsStoreKEK, salt="tfclone-signed-url", info="v1")` (supports verifying against both active and retiring KEKs during rotation).
- **Canonical Input:** `${method.toUpperCase()}\n${canonicalPathname}\n${expUnixSec}\n${resourceScope}` — **explicitly excluding `url.search` (query string)** so `?offset=&limit=` mutations never invalidate the signature!
- **Token Format:** `{base64url(HMAC-SHA256(key, canonicalInput))}.{expUnixSec}` embedded directly in the path segment `/signed/{sig}.{exp}/...`.
- **Verification:** Constant-time check via `crypto.subtle.verify("HMAC", ...)`, reject `401` on invalid signature, reject `410 Gone` on `now > exp`.
- **Log URL Expiry Anchoring:** For `plans/:id/logs` and `applies/:id/logs`, the middleware checks `RunDO` phase status: while the phase is still running, expiry is NOT enforced mid-stream; once terminal, expiry is anchored at `max(phaseCompletedAt, issuedAt) + 3600s` (60 minutes), returning `410 Gone` after expiration.

### 5.2 Exact Terraform `>1.17` Wire Quirks Matrix

Every quirk below was identified directly from `hashicorp/terraform` (`internal/cloud`), `hashicorp/go-tfe`, and empirical compatibility testing:

| # | Wire Quirk | Exact Server Behavior Required in `tfclone` |
| :--- | :--- | :--- |
| **1** | **`STX` (`0x02`) & `ETX` (`0x03`) Log Framing** | `GET /signed/{sig}.{exp}/(plans\|applies)/:id/logs?offset=&limit=` MUST synthesize ASCII `STX` (`0x02`) at absolute byte offset `0`, serve raw UTF-8/ANSI bytes contiguously across the live `RunDO` -> cold R2 handoff, and append ASCII `ETX` (`0x03`) as the final byte **ONLY** when the phase has reached a terminal state (`phase_done === true`). Never emit `ETX` prematurely or `go-tfe` truncates logs. |
| **2** | **3 Apply Log Preamble Lines** | Terraform's `internal/cloud` apply log reader unconditionally discards the first **3 lines** of every apply log (expecting HCP Terraform's 3-line version/runner banner). `RunDO` MUST prepend an exact 3-line `APPLY_LOG_PREAMBLE` immediately after `STX` (`0x02`) on apply streams (e.g., `Terraform v1.17.x\nInitializing remote apply...\n\n`) so the first real apply output line is never eaten! |
| **3** | **Confirmation Checkpoint Race Guard** | Even after the Plan container exits and plan summary counts are computed, `GET /api/v2/plans/:id` MUST continue reporting `plan.status = "running"` and `GET /api/v2/runs/:id` MUST report `run.status = "planning"` until `RunWorkflow` has durably persisted the approval checkpoint (`is_confirmable = true` in `RunDO`). Otherwise the CLI polls `planned`, observes `is-confirmable: false`, and exits without prompting `Do you want to perform these actions?`. |
| **4** | **`307 Temporary Redirect` on State Download (Bearer Stripping + R2 Native SSE-C)** | Because R2 state objects are encrypted at rest with **R2 native SSE-C (`ssecKey` from Secrets Store)** (keeping raw `.tfstate` JSON in R2 with zero custom `TFC1` chunked AEAD binary framing), `GET /api/v2/state-versions/:id/download` audits the read to `AuditSinkDO` and returns **`307 Temporary Redirect`** (`Cache-Control: no-store`) to `https://downloads.<host>/signed/{sig}.{exp}/state-versions/:sv_id/raw` (60s TTL). Because `downloads.<host>` is a distinct host, Go's `net/http` client **automatically strips the `Authorization: Bearer` header** on redirect, while the Worker calls `env.STATE_BUCKET.get(key, { ssecKey })` and returns `new Response(obj.body)` **zero-copy** with zero JS decryption or buffering. |
| **5** | **All Outputs on Page 1** | `GET /api/v2/workspaces/:id/current-state-version-outputs` ignores small default pagination and returns **all** outputs on page 1 (`page[size] = max(requested, totalCount)`), because Terraform CLI `terraform output` and `data.tfe_outputs` only inspect page 1. |
| **6** | **Bare Config Upload PUTs** | `go-tfe` uploads `.tar.gz` config tarballs via `PUT <upload-url>` with bare `Content-Type: application/octet-stream` and no `Authorization` header. Our `/signed/{sig}.{exp}/configuration-versions/:id/upload` route does NOT sign `Content-Type` or `Content-Length`, streams zero-copy directly into R2 with native SSE-C (`ssecKey`), and enforces a streaming `250 MiB` cap (`413`). |
| **7** | **Two-Step State Upload + Verbatim JSON** | Modern Terraform (`>1.17`) defaults to two-step upload (`POST /state-versions` omitting `state`, followed by `PUT hosted-state-upload-url` and optional `PUT hosted-json-state-upload-url`). `tfclone` supports BOTH two-step and inline base64 modes, and stores state bytes **verbatim** without JSON re-serialization so Terraform `1.12+` managed resource identity metadata is never stripped. |
| **8** | **Terraform 1.16+ Uppercase Key/Value Tag Matching** | `GET /api/v2/organizations/:org/workspaces?search[tags]=...` and `tag-bindings` preserve exact case for key/value tags (e.g., `Env:Prod`, `Team:CoreInfra`) rather than lowercasing all tag queries. |
| **9** | **Terraform 1.17+ `-minimal-refresh` & Modern CLI Flags** | `POST /api/v2/runs` accepts and persists `minimal-refresh`, `refresh`, `refresh-only`, `target-addrs`, `replace-addrs`, `allow-empty-apply`, `save-plan`, and `variables` (`CliRunVariables`), forwarding them verbatim to `RunnerProvider` (§2 of [Doc 04](./04-workflows-runners-and-streaming.md)). |
| **10** | **Saved Plan & Stale Plan Rejection (`plan -out`)** | Runs created with `save-plan: true` record `(base_lineage, base_serial)` in `WorkspaceDO` and release the FIFO queue while parked. If another run applies and increments `serial` before the saved plan is applied, `POST /runs/:id/actions/apply` rejects with `409 Conflict` (`SAVED_PLAN_STALE`) and marks the parked run `discarded`. |

---

## 6. GitHub Inbound Webhook Engine (`/webhooks/github` -> `RepoDO`)

GitHub webhooks drive speculative PR plans, Commit Status Checks, PR summary comments, and default-branch mutating runs. Routing every verified delivery directly to the repository's **`RepoDO`** isolates idempotency, rate-limit deduplication, and PR comment updates per repository with zero D1 write amplification.

### 6.1 End-to-End Webhook Flow

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant Edge as Worker (/webhooks/github)
    participant RDO as RepoDO (owner/repo)
    participant R2 as Cloudflare R2
    participant WSDO as WorkspaceDO(s)
    participant WF as RunWorkflow
    participant AUD as AuditSinkDO

    GH->>Edge: POST /webhooks/github (X-Hub-Signature-256, X-GitHub-Delivery)
    Edge->>Edge: Cap body <= 5 MiB + Verify HMAC-SHA256 (constant-time)
    Edge->>Edge: Reject deliveries older than 3 days (if timestamp present)
    Edge->>RDO: RPC handleDelivery(deliveryId, event, payloadBytes, headers)
    RDO->>RDO: SQLite INSERT OR IGNORE deliveries(delivery_id)
    alt Duplicate Delivery
        RDO-->>Edge: 200 OK { deduplicated: true }
    else New Delivery
        RDO->>R2: PUT webhooks/<owner>/<repo>/<yyyy>/<mm>/<dd>/<deliveryId>.json.gz
        RDO->>RDO: Match bound_workspaces by branch + working_directory / trigger_prefixes / trigger_patterns
        par Fan-out per matching Workspace
            RDO->>WSDO: enqueueVcsRun({ event, sha, prNumber, speculative, autoApply })
            WSDO->>WF: create RunWorkflow
        end
        RDO->>GH: POST /statuses/{sha} (state: pending, deduplicated in RepoDO SQLite)
        RDO->>AUD: appendAudit({ type: "webhook.received", deliveryId, matchedWorkspaces })
        RDO-->>Edge: 202 Accepted { deliveryId, triggeredRuns }
    end
```

### 6.2 Ingress Security & Verification (`/webhooks/github`)

1. **Bounded Raw Body Read:** Stream request body into memory with a strict `5 MiB` cap (`413 Payload Too Large` if exceeded) before parsing JSON.
2. **Constant-Time HMAC-SHA256 Verification:**
   - Read `X-Hub-Signature-256` (`sha256=<hex>`).
   - Verify via `crypto.subtle.verify("HMAC", key, sigBytes, rawBodyBytes)` against `GITHUB_WEBHOOK_SECRET` (and optional `GITHUB_WEBHOOK_SECRET_PREVIOUS` for zero-downtime secret rotation). Never use string `===`!
   - Missing or invalid signature returns `401 Unauthorized` immediately without invoking any DO.
3. **Required Headers & Stale Guard:** Require `X-GitHub-Delivery` (UUID) and `X-GitHub-Event`. Reject payloads whose commit/event timestamp is older than `MAX_DELIVERY_AGE = 3 days` to prevent replay floods.
4. **Direct `RepoDO` Routing:** Extract `payload.repository.full_name` (lowercased canonical `owner/repo`) and dispatch directly via `ctx.exports.RepoDO.getByName(repoFullName)`.

### 6.3 `RepoDO` SQLite Schema & Responsibilities

`RepoDO` maintains strictly bounded operational tables (never storing raw webhook bodies in SQLite or D1), cleanly separating internal ingress deduplication from the simplified Web UI / API delivery log:

```sql
-- RepoDO SQLite schema (one DO instance per "owner/repo")

-- Internal ingress idempotency table ONLY (delivery_id is NEVER exposed in Web UI delivery logs)
CREATE TABLE IF NOT EXISTS webhook_dedup (
  delivery_id TEXT PRIMARY KEY,          -- Internal X-GitHub-Delivery UUID deduplication
  received_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_webhook_dedup_received ON webhook_dedup(received_at);

-- Simplified Webhook Delivery Log exposed to Web UI / API:
-- Strictly lean fields: timestamp, repo/event, matched workspace, triggered run, status, latency.
-- Signature digests, delivery IDs, and changed-file lists are intentionally NOT stored or exposed here.
CREATE TABLE IF NOT EXISTS webhook_delivery_log (
  log_id TEXT PRIMARY KEY,               -- ULID
  received_at INTEGER NOT NULL,          -- Timestamp (epoch ms)
  repo_full_name TEXT NOT NULL,          -- e.g. "acme/infra-network"
  event_type TEXT NOT NULL,              -- e.g. "pull_request.opened", "push"
  matched_workspace_id TEXT,             -- Matched workspace ID (NULL if none)
  matched_workspace_name TEXT,           -- Matched workspace display name
  triggered_run_id TEXT,                 -- Triggered run ID (NULL if ignored/rejected)
  status TEXT NOT NULL,                  -- queued | ignored | rejected | error
  latency_ms INTEGER NOT NULL            -- End-to-end ingress processing latency
);
CREATE INDEX IF NOT EXISTS idx_webhook_log_received ON webhook_delivery_log(received_at DESC);

CREATE TABLE IF NOT EXISTS bound_workspaces (
  workspace_id TEXT PRIMARY KEY,
  workspace_name TEXT NOT NULL,
  project_name TEXT NOT NULL,
  branch TEXT NOT NULL,                  -- empty string = repo default branch
  working_directory TEXT NOT NULL DEFAULT '',
  trigger_prefixes_json TEXT NOT NULL DEFAULT '[]',
  trigger_patterns_json TEXT NOT NULL DEFAULT '[]',
  file_triggers_enabled INTEGER NOT NULL DEFAULT 1,
  speculative_enabled INTEGER NOT NULL DEFAULT 1,
  auto_apply INTEGER NOT NULL DEFAULT 0,
  queue_all_runs INTEGER NOT NULL DEFAULT 1,
  oauth_token_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Deduplicates GitHub Commit Status posts (avoids GitHub's 1,000 statuses/commit limit)
CREATE TABLE IF NOT EXISTS commit_statuses (
  commit_sha TEXT NOT NULL,
  context TEXT NOT NULL,                 -- e.g. "tfclone / prod-network"
  last_state TEXT NOT NULL,              -- pending | success | failure | error
  last_description TEXT NOT NULL,
  last_target_url TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (commit_sha, context)
);

-- Tracks one consolidated upsertable PR summary comment per PR
CREATE TABLE IF NOT EXISTS pr_comments (
  pr_number INTEGER PRIMARY KEY,
  github_comment_id INTEGER,
  head_sha TEXT NOT NULL,
  workspace_summaries_json TEXT NOT NULL DEFAULT '{}', -- wsId -> { name, runId, status, add, change, destroy }
  updated_at INTEGER NOT NULL
);
```

- **Rolling Retention & Simplified UI Contract:** A periodic `RepoDO` alarm (daily) prunes `webhook_dedup` and `webhook_delivery_log` rows older than 30 days and `commit_statuses`/`pr_comments` older than 90 days; optional permanent webhook archives remain in R2 under `webhooks/<owner>/<repo>/<yyyy>/<mm>/<dd>/<deliveryId>.json.gz` (subject to R2 bucket lifecycle policy). The Web UI `GitHub` delivery log API returns **only** `{ timestamp, repo, event, matchedWorkspace, triggeredRun, status, latencyMs }` — never exposing signature digests, delivery IDs, or changed-file lists.

### 6.4 Branch & Path Filtering Rules

For every `bound_workspaces` entry in `RepoDO`:

1. **Branch Match:**
   - For `push`: `ref === "refs/heads/" + (ws.branch || payload.repository.default_branch)`.
   - For `pull_request`: `payload.pull_request.base.ref === (ws.branch || payload.repository.default_branch)` AND `ws.speculative_enabled === 1`.
2. **Changed Files Resolution:**
   - For `pull_request`: fetch paginated file list via GitHub API `GET /repos/{owner}/{repo}/pulls/{pr}/files` (cached per `(prNumber, headSha)` inside `RepoDO`).
   - For `push`: union `added`, `modified`, `removed` across `payload.commits` (falling back to GitHub Compare API if `commits` is truncated by GitHub).
3. **Path Trigger Evaluation (when `file_triggers_enabled === 1`):**
   - Normalize all paths (strip leading `./` and `/`).
   - If `trigger_patterns` is non-empty: match using gitignore/glob semantics (`picomatch`, supporting `!` negation patterns).
   - Else: match if any changed file starts with `working_directory` (normalized with trailing `/`, or any file if `working_directory === ""`) OR any prefix in `trigger_prefixes`.
   - If `file_triggers_enabled === 0`: trigger unconditionally on branch match.

### 6.5 Event-Specific Execution, Status Dedup & Idempotent PR Comment Upsert

| GitHub Event & Action | Behavior in `RepoDO` |
| :--- | :--- |
| **`ping`** | Archive to R2, record healthy webhook ping timestamp, return `200 OK`. |
| **`pull_request` (`opened`, `synchronize`, `reopened`)** | 1. Cancel any superseded in-flight speculative runs from an older SHA on the same `pr_number` (if `synchronize`).<br>2. For each matching workspace, download/pin repo tarball at `pull_request.head.sha` into encrypted R2 config version (`cv-*`, `speculative: true`), enqueue a **speculative run** in `WorkspaceDO` (bypasses write lock; runs concurrently).<br>3. Post GitHub Commit Status `pending` (`context: "tfclone / <workspaceName>"`, `target_url: "https://<host>/runs/<runId>"`) — skipped if `(headSha, context)` already has identical `(state, description, target_url)` in `commit_statuses`. |
| **`pull_request` (`closed` without merge)** | Cancel any still-running speculative PR plans for `pr_number` across affected `WorkspaceDO`s. |
| **`push` (to workspace tracked branch)** | 1. Ignore branch deletions (`payload.deleted === true`).<br>2. For each matching workspace (where `queue_all_runs === 1`), pin commit tarball at `payload.after` (`cv-*`, `speculative: false`) and enqueue a **mutating run** in `WorkspaceDO`'s FIFO queue.<br>3. `RunWorkflow` honors `workspace.auto_apply`: clean non-empty plans auto-advance to Apply when `auto_apply === true`, or pause at `step.waitForEvent("run_decision")` when `false`.<br>4. Report Commit Status (`pending` -> `success` / `failure` / `error`) on `payload.after` via `RepoDO`. |

**Callback RPC from `RunWorkflow` (`RepoDO.reportRunStatus`):**
Whenever a VCS-triggered run transitions (`planning`, `planned`, `planned_and_finished`, `applying`, `applied`, `errored`, `discarded`, `canceled`, `force_canceled`), `RunWorkflow` calls `RepoDO.reportRunStatus(...)`:
1. **Commit Status Check Dedup:** Checks `commit_statuses` in `RepoDO` SQLite. Only calls `POST /repos/{owner}/{repo}/statuses/{sha}` if `(state, description, targetUrl)` actually changed, preventing GitHub's 1,000-statuses-per-commit cap from ever being breached.
2. **Idempotent PR Summary Comment Upsert (for PR Speculative Plans):**
   - Updates `pr_comments.workspace_summaries_json[workspaceId]` inside `RepoDO` SQLite (serialized per repo, eliminating concurrent PR comment races when a monorepo PR triggers 10 workspaces simultaneously!).
   - Renders a single compact Markdown table containing a hidden anchor `<!-- tfclone-pr-summary:pr-<N> -->` with columns `Workspace | Status | Plan Diff (+add / ~chg / -del) | Run Link`.
   - If `github_comment_id` is stored, sends `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}`.
   - If absent (e.g., first run on PR or DO state reset), searches existing comments for the hidden marker before creating via `POST /repos/{owner}/{repo}/issues/{pr}/comments` and persisting `github_comment_id` — guaranteeing **exactly one** cleanly updated summary comment per PR.

---

## 7. Verification & Compatibility Gates

All protocol contracts in this document are verified continuously by the 3-tier compatibility pyramid ([integration-test-suites.md](../other-implementations/integration-test-suites.md)):

1. **Tier 1 (`@cloudflare/vitest-pool-workers`):** JSON:API schema & recursive `?include=` tests, `omitempty` PATCH regression tests, `/signed/{sig}.{exp}/` query-mutability & expiry-anchoring tests, `STX`/`ETX` + 3-line apply preamble tests, `WorkspaceDO` lock & two-step state CAS race tests, D1 session bookmark read-after-write tests, `RunTrigger` DAG cycle (incl. disabled edges) tests, and `RepoDO` webhook HMAC + idempotency + PR comment upsert tests.
2. **Tier 2 (Stock Terraform `>1.17` E2E):** Headless `terraform login` PKCE, `init` with uppercase key/value tags (1.16+), `-minimal-refresh` (1.17+), `plan -out` + stale plan `409` rejection, `apply`, `output`, `state list/pull/push/mv/rm`, `force-unlock`, and mock-GitHub webhook PR -> merge E2E.
3. **Tier 3 (Upstream HashiCorp Conformance):** Unmodified `hashicorp/go-tfe` integration tests (~70+ tests) and `hashicorp/terraform-provider-tfe` `TestAccTFE*` acceptance tests targeting our `/api/v2/*` surface.

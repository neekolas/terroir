# 02 — Actor State Model, D1 Read Replication ADR, Storage DDL & Cryptography

*Engineering Design Document · `tfclone` v1.0*  
*Last Updated: December 16, 2026*  
*Scope: Noun-per-DO Actor Topology, D1 vs. `OrgDO` ADR, Complete SQLite Schemas, `WorkspaceDO` CAS State Machine & Option 2 Container State Path, Hybrid-PQ-Wrapped R2 Native SSE-C (`ssecKey`) + Small-Secret Envelope Crypto (v1.0 single active `PQ_KEK_PRIV_V1`; `KeyRotationWorkflow` deferred to v1.1), Operator CLI Break-Glass Recovery, & R2 Audit Archival*

---

## 1. Noun-per-DO Actor Topology & Storage Philosophy

`tfclone` separates **bounded global relational metadata** (Cloudflare D1 with Global Read Replication), **strongly consistent domain coordination** (one SQLite-backed Durable Object per domain noun), and **unbounded binary/append-only payloads** (Cloudflare R2).

> **Hard Storage Invariant:** Neither D1 (hard 10 GB ceiling) nor DO SQLite (8 MB row cap, 128 MB isolate RAM) EVER stores raw `.tfstate` blobs, `.tfplan` binaries, configuration tarballs, historical run logs, or unbounded audit trails. All unbounded data streams directly to immutable, write-once **R2** keys.

```mermaid
flowchart TD
    Edge["Edge Worker<br/>(Hono HTTP + Access/Bearer Auth + D1 Session Middleware)"]

    subgraph BoundedD1["Bounded Global Metadata (~10-50 MB)"]
        D1["Cloudflare D1<br/>(Global Read Replication + Sessions/Bookmarks)<br/>Users, Teams, API Tokens, OIDC Keys, KEK Registry,<br/>Compact Directory Indexes, Audit Manifests"]
    end

    subgraph NounDOs["Noun-per-DO SQLite Actors (Strong Consistency)"]
        PDO["ProjectDO<br/>(1 per Project)"]
        WDO["WorkspaceDO<br/>(1 per Workspace)"]
        REDO["RepoDO<br/>(1 per GitHub Repo)"]
        RDO["RunDO<br/>(1 per Run + Hot Logs)"]
        VDO["VariableSetDO<br/>(1 per Variable Set)"]
        RNDO["RunnerDO<br/>(1 per Phase + Container)"]
        OHDO["OrgHubDO<br/>(Hibernated WS Sync Hub)"]
        ASDO["AuditSinkDO<br/>(Buffered R2 Audit Flusher)"]
    end

    subgraph Workflows["Durable Cloudflare Workflows (v1.0; v1.1 adds KeyRotationWorkflow)"]
        TRW["TerraformRunWorkflow"]
        DDW["DriftDetectionWorkflow"]
        OSW["OrphanSweepWorkflow"]
    end

    subgraph UnboundedR2["Unbounded Storage (Cloudflare R2 + Secrets Store)"]
        R2S["R2: STATE_BUCKET (Native SSE-C)<br/>Raw .tfstate JSON & Outputs<br/>(Per-object ssecKey wrapped by PQ_KEK)"]
        R2A["R2: ARTIFACTS_BUCKET (Native SSE-C)<br/>Plans, Config Tarballs, Optional TF Binary Cache,<br/>Archived Run Logs + Indexes"]
        R2U["R2: AUDIT_BUCKET<br/>audit/YYYY/MM/DD/HH/ulid.jsonl.gz<br/>(Immutable WORM Archival)"]
        SS["Secrets Store (44B base64 slot)<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>Single active slot in v1.0; v1.1 rotation-ready"]
    end

    Edge --> D1
    Edge --> PDO
    Edge --> WDO
    Edge --> REDO
    Edge --> RDO
    Edge --> VDO
    Edge --> OHDO
    Edge --> ASDO

    TRW --> WDO
    TRW --> RDO
    TRW --> RNDO
    DDW --> WDO
    OSW --> WDO
    OSW --> R2S
    OSW --> R2A

    RNDO -->|"tfc_exec_ backend http"| Edge
    RNDO --> RDO
    WDO --> R2S
    WDO --> OHDO
    WDO --> ASDO
    RDO --> R2A
    RDO --> OHDO
    PDO --> OHDO
    ASDO --> R2U
    ASDO --> D1
    WDO -.-> SS
    VDO -.-> SS
    Edge -.-> SS
```

### 1.1 Actor Addressing, Pinning & Concurrency Rules

Every Durable Object follows four strict engineering rules:

1. **Deterministic Naming (`ctx.exports.<Class>.getByName(key)`):**
   - `ProjectDO`: `project:<projectId>` (e.g., `project:prj-01J...`)
   - `WorkspaceDO`: `workspace:<workspaceId>` (e.g., `workspace:ws-01J...`)
   - `RepoDO`: `repo:<repoId>` (e.g., `repo:repo-01J...`)
   - `RunDO`: `run:<runId>` (e.g., `run:run-01J...`) — *Note: deliberately consolidates hot streaming logs (previously sketched as `RunLogDO`) into `RunDO` so run state transitions, `STX`/`ETX` CLI framing, and R2 log finalization share a single atomic SQLite boundary with zero split-brain.*
   - `VariableSetDO`: `varset:<varsetId>` (e.g., `varset:varset-01J...`)
   - `RunnerDO`: `runner:<phase>:<runId>` (e.g., `runner:plan:run-01J...`, `runner:apply:run-01J...`)
   - `OrgHubDO`: `org-hub:primary` (singleton Hibernated WebSocket fan-out hub for single-org UI sync)
   - `AuditSinkDO`: `audit-sink:shard-0` (expandable to `shard-0..N` if event rates ever exceed ~500 events/s)
2. **Entity Identity Pinning Guard:** Because Cloudflare Durable Objects do not expose their `idFromName` input string inside the DO class, every Noun DO persists its `entity_id` in its `meta` table on first initialization and asserts `meta.entity_id === req.entityId` on every subsequent RPC — eliminating any risk of cross-workspace/cross-project key confusion.
3. **Constructor-Only `blockConcurrencyWhile()`:** `ctx.blockConcurrencyWhile()` is called **exclusively** inside the constructor for idempotent `CREATE TABLE IF NOT EXISTS` schema migrations. It is NEVER called on normal RPC handlers or across `fetch()`/R2 I/O.
4. **In-Memory `serialize()` Mutex + Synchronous `transactionSync()`:** Whenever a mutation spans an `await` (e.g., streaming encryption + R2 `put()`), the DO protects state consistency with an in-memory promise-chain mutex (`serialize()`) AND performs final state validation/commits inside a strictly synchronous `this.ctx.storage.transactionSync(() => ...)` block.

---

## 2. Noun-per-DO RPC Contracts

All DO-to-DO and Worker-to-DO calls use strongly typed Workers RPC (`DurableObject` subclass methods). Callers pass a verified `ActorContext` (stripped of client-supplied headers at the edge); Noun DOs re-verify entity-level RBAC invariants before mutating state.

```typescript
// Shared internal call envelope (validated by Edge Worker, re-checked by Noun DO)
export interface ActorContext {
  readonly actorType: "user" | "team_token" | "org_token" | "ephemeral_run" | "system_workflow";
  readonly actorId: string;
  readonly requestId: string;
  readonly resolvedPermissions: ReadonlySet<string>; // Defense-in-depth re-check
  readonly runScope?: { readonly runId: string; readonly phase: "plan" | "apply" };
}

export interface ProjectDORpc {
  initProject(ctx: ActorContext, input: CreateProjectInput): Promise<ProjectSnapshot>;
  getProject(ctx: ActorContext): Promise<ProjectSnapshot>;
  updateProject(ctx: ActorContext, patch: UpdateProjectPatch): Promise<ProjectSnapshot>;
  upsertTeamAccess(ctx: ActorContext, grant: TeamProjectAccessGrant): Promise<void>;
  removeTeamAccess(ctx: ActorContext, teamId: string): Promise<void>;
  attachVariableSet(ctx: ActorContext, varsetId: string): Promise<void>;
  detachVariableSet(ctx: ActorContext, varsetId: string): Promise<void>;
  syncWorkspaceSummary(summary: WorkspaceSummaryProjection): Promise<void>;
  removeWorkspaceSummary(workspaceId: string): Promise<void>;
  deleteProject(ctx: ActorContext): Promise<{ deleted: true }>; // Refuses if child workspaces exist
}

export interface WorkspaceDORpc {
  initWorkspace(ctx: ActorContext, input: CreateWorkspaceInput): Promise<WorkspaceSnapshot>;
  getWorkspace(ctx: ActorContext): Promise<WorkspaceSnapshot>;
  updateWorkspace(ctx: ActorContext, patch: UpdateWorkspacePatch): Promise<WorkspaceSnapshot>;

  // Locking & State CAS (see Section 5)
  acquireLock(ctx: ActorContext, req: LockRequest): Promise<LockResult>; // 200 | 423
  releaseLock(ctx: ActorContext, req: UnlockRequest): Promise<UnlockResult>; // 200 | 409
  forceUnlock(ctx: ActorContext, req: ForceUnlockRequest): Promise<UnlockResult>;
  prepareStateUpload(ctx: ActorContext, req: PrepareStateUploadReq): Promise<WriteTicket>;
  commitStateVersion(ctx: ActorContext, req: CommitStateVersionReq): Promise<CommitStateResult>;
  stageRefusedState(ctx: ActorContext, req: StageRefusedStateReq): Promise<StagedStateRecord>;
  reconcileStagedState(ctx: ActorContext, stagingId: string, action: "commit" | "discard"): Promise<void>;
  restoreStateVersion(ctx: ActorContext, targetStateVersionId: string): Promise<StateVersionRecord>;
  listStateVersions(ctx: ActorContext, page: CursorPage): Promise<StateVersionPage>;

  // FIFO Run Queue & Speculative Concurrency
  enqueueRun(ctx: ActorContext, req: EnqueueRunReq): Promise<EnqueueRunResult>;
  finalizeRun(runId: string, terminalStatus: TerminalRunStatus, summary?: RunFinalSummary): Promise<NextRunWakeup | null>;

  // Variables & Precedence Inputs
  upsertVariable(ctx: ActorContext, input: UpsertVariableInput): Promise<VariableMetadata>;
  deleteVariable(ctx: ActorContext, varId: string): Promise<void>;
  resolveRunVariables(runId: string): Promise<EncryptedVariableBundle[]>; // Only callable by RunnerDO/Workflow

  // RBAC Overrides, Triggers, Drift & GC (Post-1.0 v1.1 adds rekeyPqBatch for KeyRotationWorkflow)
  upsertWorkspaceAccess(ctx: ActorContext, grant: TeamWorkspaceAccessGrant): Promise<void>;
  setRunTriggerEdges(ctx: ActorContext, edges: RunTriggerEdge[]): Promise<void>;
  recordDriftCheckResult(runId: string, outcome: DriftOutcome): Promise<DriftStateSnapshot>;
  popOrphanGcKeys(limit: number): Promise<OrphanR2Record[]>;
  ackOrphanGcKeys(ids: string[]): Promise<void>;
}

export interface RepoDORpc {
  initRepo(ctx: ActorContext, input: CreateRepoInput): Promise<RepoSnapshot>;
  recordWebhookDelivery(deliveryId: string, event: string, payloadSha256: string): Promise<{ duplicate: boolean }>;
  upsertWorkspaceRoute(ctx: ActorContext, route: WorkspaceRepoRoute): Promise<void>;
  removeWorkspaceRoute(ctx: ActorContext, workspaceId: string): Promise<void>;
  matchChangedFiles(branch: string, changedPaths: string[], eventType: "pr" | "push"): Promise<MatchedWorkspaceRoute[]>;
  trackPrSpeculativeRun(req: TrackPrRunInput): Promise<PrCommentUpsertPlan>;
  recordPrCommentId(prNumber: number, githubCommentId: number): Promise<void>;
  shouldPostCommitStatus(sha: string, context: string, digest: string): Promise<boolean>;
}

export interface RunDORpc {
  initRun(ctx: ActorContext, input: CreateRunInput): Promise<RunSnapshot>;
  getRun(ctx: ActorContext): Promise<RunSnapshot>;
  transitionPhase(req: RunTransitionInput): Promise<RunSnapshot>;
  recordDecision(ctx: ActorContext, decision: RunDecisionInput): Promise<RunSnapshot>;
  // Scoped single-run `tfc_exec_<runId>_<random>` Bearer token for Option 2 container backend "http"
  mintEphemeralRunToken(phase: "plan" | "apply", ttlSeconds: number): Promise<{ token: string; expiresAt: string }>;
  validateEphemeralRunToken(tokenSha256: string): Promise<{ valid: boolean; phase?: "plan" | "apply"; workspaceId?: string }>;
  revokeEphemeralRunToken(): Promise<void>;

  // Hot Streaming Log Fan-Out (WebSockets ?afterSeq= & CLI STX/ETX log-read-url)
  appendLogChunk(phase: "plan" | "apply", seq: number, bytes: Uint8Array, isTerminal: boolean): Promise<void>;
  readLogRangeForCli(phase: "plan" | "apply", byteOffset: number, limit: number): Promise<CliLogSlice>;
  flushPhaseLogToR2(phase: "plan" | "apply"): Promise<LogArchiveReceipt>;
  // WebSocket upgrade handled via fetch() -> ctx.acceptWebSocket(server, [`phase:${phase}`])
}

export interface VariableSetDORpc {
  initVariableSet(ctx: ActorContext, input: CreateVarSetInput): Promise<VariableSetSnapshot>;
  updateVariableSet(ctx: ActorContext, patch: UpdateVarSetPatch): Promise<VariableSetSnapshot>;
  upsertVariable(ctx: ActorContext, input: UpsertVariableInput): Promise<VariableMetadata>;
  deleteVariable(ctx: ActorContext, varId: string): Promise<void>;
  assignScope(ctx: ActorContext, scopeType: "project" | "workspace", scopeId: string): Promise<void>;
  unassignScope(ctx: ActorContext, scopeType: "project" | "workspace", scopeId: string): Promise<void>;
  getEncryptedVariablesForRun(workspaceId: string, projectId: string): Promise<EncryptedVariableBundle[]>;
  // Post-1.0 (v1.1): rekeyPqBatch(fromPqKekId: string, toPqKekId: string): Promise<{ rekeyed: number; remaining: number }>;
}

export interface RunnerDORpc {
  executePhase(req: RunnerPhaseRequest): Promise<RunnerPhaseResult>;
  cancelAndDestroy(): Promise<{ terminated: boolean }>;
  getPhaseHealth(): Promise<RunnerHealthStatus>;
}

export interface OrgHubDORpc {
  publishDelta(delta: OrgSyncDelta, d1Bookmark?: string): Promise<{ hubSeq: number }>;
  broadcastRbacRevocation(targetType: "user" | "team", targetId: string, revokedScopeIds: string[], d1Bookmark: string): Promise<void>;
  // Browser WebSocket connections upgraded via fetch() with verified ActorContext + compact <16 KB serializeAttachment
}

export interface AuditSinkDORpc {
  ingest(events: AuditEvent[]): Promise<{ accepted: number }>;
  queryRecentHot(filter: HotAuditFilter): Promise<AuditEvent[]>;
  forceFlush(): Promise<AuditFlushReceipt | null>;
}
```

---

## 3. ADR: Users & Organization-Level Configuration — `D1 with Global Read Replication & Bookmarks` vs. Singleton `OrgDO`

### 3.1 Context

`tfclone` is a single-organization deployment with global engineering users (Web UI via Cloudflare Access, stock Terraform CLI via `Authorization: Bearer` tokens, GitHub Actions CI identities). Every single incoming HTTP request requires looking up **bounded global org state**:
- Users (keyed by Cloudflare Access `sub`), Teams, Team Memberships, Access Group Mappings
- API Token SHA-256 lookup hashes (hot path on every `/api/v2/*` CLI/provider call)
- Organization settings, OAuth PKCE 60-second auth codes, OIDC Issuer RSA signing keys & provider templates, KEK keyring metadata
- Compact Org Directory Index (project names, workspace names/tags/lock/drift summaries, variable set summaries, repo bindings, global RBAC lookup index, run trigger DAG edges)

Total size of this bounded state for even a large enterprise organization (2,000 users, 5,000 workspaces, 10,000 active tokens) stays strictly under **30–50 MB** (0.5% of D1's 10 GB limit), because all unbounded data lives in R2.

Two architectural options exist on Cloudflare:
- **Option A:** **Cloudflare D1 with Global Read Replication (`read_replication.mode = "auto"`) + D1 Sessions & Bookmarks (`env.DB.withSession()`).**
- **Option B:** A **Singleton `OrgDO` (SQLite Durable Object)** pinned to a single Cloudflare PoP.

### 3.2 Detailed Pros & Cons Comparison

| Engineering Dimension | **Option A: D1 + Global Read Replication & Bookmarks** | **Option B: Singleton `OrgDO` (SQLite DO)** |
| :--- | :--- | :--- |
| **Global Auth Hot-Path Latency** (`GET/POST /api/v2/*` token hash lookup) | **PRO:** `withSession("first-unconstrained")` reads from the nearest regional D1 read replica (**<5–15 ms** globally across US/EU/APAC). Critical for chatty Terraform CLI operations (`init`/`plan` sends 20–40 sequential API calls). | **CON:** Every CLI/API request worldwide pays a cross-ocean round-trip (**80–250 ms** per call) to the single PoP hosting `OrgDO` unless aggressively cached in isolate memory (which introduces stale revocation windows). |
| **Relational Queries, Joins & Filtering** (Workspace search by tag/name/project/drift, `hashicorp/tfe` pagination) | **PRO:** First-class multi-table SQL joins, composite indexes, full-text/prefix search, `COUNT(*)` pagination, and declarative D1 SQL migrations (`migrations/*.sql`). | **MIXED:** Also SQLite, so SQL joins work, **but** heavy org-wide listing queries execute on the same single-threaded JS event loop as token auth and mutations, causing head-of-line blocking. |
| **Write Throughput & Concurrency** | **PRO/MIXED:** Single primary writer handles org-level writes (~hundreds of writes/sec), while read replicas absorb 99% of read traffic cleanly with zero contention on the writer. | **CON:** Single-threaded bottleneck for BOTH reads and writes. A spike in CI API traffic or UI catalog fetches directly competes with org mutations on the same isolate. |
| **Read-Your-Writes Consistency** | **PRO (via Sessions API):** `env.DB.withSession(bookmark)` guarantees sequential consistency; callers passing `X-TFClone-D1-Bookmark` / cookie always read at-or-after their prior write commit. | **PRO (Native):** Strictly linearizable without bookmark plumbing. |
| **Immediate Token Revocation & Security-Critical Writes** | **REQUIRES CARE:** Default unconstrained replica reads can lag by tens of milliseconds. Solved deterministically by routing revocations & security-critical checks (`first-primary`), broadcasting instant tombstones via `OrgHubDO`, and enforcing `first-primary` on sensitive state/apply/admin endpoints. | **PRO:** Instantly linearizable everywhere (at the cost of global cross-ocean RTT on every request). |
| **10 GB Storage Ceiling** | **SAFE (by design):** Because Audit Logs, Run Logs, State Blobs, and Plans live in **R2**, D1 stays bounded to **<50 MB**. | **SAME:** DO SQLite also has a 10 GB per-DO ceiling (same R2 offloading rule applies). |
| **Multi-Region Resilience & Read Availability** | **PRO:** Managed regional read replicas automatically serve global reads and scale horizontally at zero extra cost (`read_replication.mode = "auto"`). | **CON:** Single-PoP SPOF for all org auth; PoP migration briefly resets isolate state. |
| **Operational & Testing Ergonomics** | **PRO:** Native `cf d1 migrations apply`, Time Travel point-in-time recovery, and `@cloudflare/vitest-pool-workers` `readD1Migrations` testing. | **CON:** Custom in-code schema migration runner and manual backup/export tooling for org catalog. |

### 3.3 Decision

**Adopt Option A: Cloudflare D1 with Global Read Replication + D1 Sessions & Bookmarks (`env.DB.withSession()`).**

*Rationale:* In a Terraform control plane, **>95% of org-level operations are reads** (Bearer token verification on `/api/v2/*`, RBAC resolution, `GET /workspaces`, `GET /projects`, `/.well-known/jwks.json`), while per-workspace write serialization (locks, state CAS, FIFO run queues) is already handled by per-workspace **`WorkspaceDO`** actors. Using D1 with Global Read Replication eliminates a global single-PoP bottleneck on every Terraform CLI request, keeps org catalog queries fast and relational, and provides deterministic read-your-writes consistency via D1 Bookmarks.

*Trade-off Accepted:* We must explicitly propagate D1 Session Bookmarks across HTTP headers, browser cookies, and `OrgHubDO` WebSocket cursors, and route security-critical reads/writes (token revocation, PKCE code redemption, RBAC mutations, state/apply authorization) with `"first-primary"` consistency.

### 3.4 D1 Sessions & Bookmark Middleware Specification

```typescript
// apps/control-plane/src/http/middleware/d1-session.ts
import type { MiddlewareHandler } from "hono";

export const D1_BOOKMARK_HEADER = "X-TFClone-D1-Bookmark";
export const D1_BOOKMARK_COOKIE = "__Host-tfclone-d1-bookmark";

/**
 * Routes requiring strict primary-first consistency to eliminate replica lag
 * on token revocation, single-use PKCE redemption, RBAC changes, or state writes.
 */
const PRIMARY_REQUIRED_PATTERNS: readonly RegExp[] = [
  /^\/oauth\/token$/,
  /^\/api\/v2\/authentication-tokens\//,
  /^\/api\/v2\/users\/.*\/authentication-tokens/,
  /^\/api\/v2\/teams\/.*\/authentication-tokens/,
  /^\/api\/v2\/organizations\/.*\/authentication-token/,
  /^\/api\/v2\/team-workspaces/,
  /^\/api\/v2\/team-projects/,
  /^\/api\/v2\/workspaces\/.*\/state-versions/,
  /^\/api\/v2\/workspaces\/.*\/actions\/(lock|unlock|force-unlock)/,
  /^\/api\/v2\/runs\/.*\/actions\/(apply|discard|cancel|force-cancel)/,
  /^\/internal\/admin\/(kek|rbac|bootstrap)/,
];

function requiresPrimaryFirst(method: string, pathname: string): boolean {
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    // All mutating HTTP verbs prefer primary-first when no explicit bookmark is provided
    // (D1 Sessions automatically route write statements to primary regardless,
    //  and first-primary ensures read-before-write precondition checks are linearizable).
    return true;
  }
  return PRIMARY_REQUIRED_PATTERNS.some((re) => re.test(pathname));
}

export const d1SessionMiddleware: MiddlewareHandler<{
  Bindings: Env;
  Variables: { dbSession: D1DatabaseSession; d1ConsistencyMode: string };
}> = async (c, next) => {
  const url = new URL(c.req.url);
  const headerBookmark = c.req.header(D1_BOOKMARK_HEADER)?.trim();
  const cookieBookmark = parseCookie(c.req.header("Cookie"), D1_BOOKMARK_COOKIE);

  let constraintOrBookmark: string;
  if (requiresPrimaryFirst(c.req.method, url.pathname)) {
    constraintOrBookmark = "first-primary";
  } else if (headerBookmark) {
    constraintOrBookmark = headerBookmark;
  } else if (cookieBookmark) {
    constraintOrBookmark = cookieBookmark;
  } else {
    // Read-heavy global edge lookups (e.g., CLI GET /api/v2/workspaces, /.well-known/jwks.json)
    constraintOrBookmark = "first-unconstrained";
  }

  const session = c.env.DB.withSession(constraintOrBookmark);
  c.set("dbSession", session);
  c.set("d1ConsistencyMode", constraintOrBookmark);

  await next();

  const updatedBookmark = session.getBookmark();
  if (updatedBookmark) {
    c.header(D1_BOOKMARK_HEADER, updatedBookmark);
    // For browser/SPA requests (non-CLI Bearer requests), also persist in __Host- cookie
    const isBrowserOrigin = !c.req.header("Authorization")?.startsWith("Bearer ");
    if (isBrowserOrigin) {
      c.header(
        "Set-Cookie",
        `${D1_BOOKMARK_COOKIE}=${encodeURIComponent(updatedBookmark)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
        { append: true },
      );
    }
  }
};
```

#### WebSocket Sync Cursor Integration (`OrgHubDO` + TanStack DB)

When any mutation updates D1 (e.g., creating a project, updating RBAC, creating a workspace) and publishes a delta to `OrgHubDO`, it passes `session.getBookmark()` alongside the delta:

```typescript
export interface OrgHubSyncFrame {
  readonly type: "delta" | "snapshot" | "rbac_revocation";
  readonly hubSeq: number;
  readonly d1Bookmark: string; // Latest D1 commit bookmark causally preceding this delta
  readonly ops: readonly SyncMutationOp[];
}
```

On the browser, the TanStack DB sync adapter stores the latest `d1Bookmark` from incoming WebSocket frames and automatically attaches `X-TFClone-D1-Bookmark: <latestBookmark>` on every subsequent HTTP fetch (`loadSubset`, `QueryCollection` pagination, or action POST). This guarantees **causal cross-channel read-your-writes consistency** between real-time DO WebSocket notifications and globally replicated D1 HTTP reads.

#### Token Revocation & `last_used_at` Write-Avoidance Rules
- **Immediate Revocation:** `DELETE /api/v2/authentication-tokens/:id` runs on `"first-primary"`, sets `revoked_at = datetime('now')`, broadcasts an `rbac_revocation` frame to `OrgHubDO` (closing active UI sockets in `<50 ms`), and because state writes, locks, applies, and admin endpoints always use `"first-primary"`, a revoked token is rejected immediately on all high-privilege paths.
- **Debounced `last_used_at`:** To prevent every `GET /api/v2/*` read from triggering a synchronous primary write to D1, `last_used_at` is updated asynchronously via `ctx.waitUntil()` **only** when `now - token.last_used_at > 5 minutes`.

---

## 4. Complete SQLite DDL (Bounded D1 + All 8 Noun DOs)

All timestamps are ISO-8601 UTC text (`YYYY-MM-DDTHH:MM:SS.SSSZ`) or Unix epoch milliseconds (`INTEGER`); all IDs are prefixed ULIDs (`ws-01J...`, `prj-01J...`, `run-01J...`).

### 4.1 Bounded D1 Schema (`apps/control-plane/migrations/0001_initial.sql`)

```sql
PRAGMA foreign_keys = ON;

-- 1. Single Organization Configuration (strictly 1 row)
CREATE TABLE organization (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  org_id                  TEXT NOT NULL UNIQUE,           -- 'org-01J...'
  name                    TEXT NOT NULL UNIQUE,           -- e.g. 'acme'
  email                   TEXT NOT NULL,
  active_state_sse_key_id TEXT NOT NULL DEFAULT 'v1',     -- Active R2 SSE-C key slot (STATE_SSE_KEY_V*)
  active_kek_id           TEXT NOT NULL DEFAULT 'v1',     -- Active DO/D1 envelope KEK slot (KEK_V*)
  default_execution_mode  TEXT NOT NULL DEFAULT 'remote' CHECK (default_execution_mode IN ('remote', 'local')),
  default_tf_version      TEXT NOT NULL DEFAULT '1.17.2',
  approval_timeout_sec    INTEGER NOT NULL DEFAULT 604800, -- 7 days
  drift_auto_pause_limit  INTEGER NOT NULL DEFAULT 5,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
) STRICT;

-- 2. Users (keyed by immutable Cloudflare Access `sub`, NEVER mutable email)
CREATE TABLE users (
  user_id      TEXT PRIMARY KEY,                         -- 'user-01J...'
  access_sub   TEXT NOT NULL UNIQUE,                     -- Cloudflare Access JWT `sub`
  email        TEXT NOT NULL UNIQUE,
  username     TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  org_role     TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('owner', 'admin', 'member')),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  rbac_epoch   INTEGER NOT NULL DEFAULT 1,               -- Monotonic bump forces WS re-auth
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
) STRICT;

-- 3. Teams & Access/IdP Group Mapping
CREATE TABLE teams (
  team_id               TEXT PRIMARY KEY,                -- 'team-01J...'
  name                  TEXT NOT NULL UNIQUE,
  access_group_name     TEXT UNIQUE,                     -- Case-sensitive Cloudflare Access / IdP group
  visibility            TEXT NOT NULL DEFAULT 'organization' CHECK (visibility IN ('organization', 'secret')),
  manage_projects       INTEGER NOT NULL DEFAULT 0 CHECK (manage_projects IN (0, 1)),
  manage_workspaces     INTEGER NOT NULL DEFAULT 0 CHECK (manage_workspaces IN (0, 1)),
  manage_vcs_settings   INTEGER NOT NULL DEFAULT 0 CHECK (manage_vcs_settings IN (0, 1)),
  manage_providers      INTEGER NOT NULL DEFAULT 0 CHECK (manage_providers IN (0, 1)),
  managed_by_iac        INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_iac IN (0, 1)),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
) STRICT;

CREATE TABLE team_memberships (
  team_id    TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  source     TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'access_idp')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, user_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_team_memberships_user ON team_memberships(user_id);

-- 4. API Tokens (User, Team, Organization — SHA-256 hash ONLY; ephemeral run tokens live in RunDO)
CREATE TABLE api_tokens (
  token_id          TEXT PRIMARY KEY,                    -- 'at-01J...'
  token_hash_sha256 TEXT NOT NULL UNIQUE,                -- lowercase hex SHA-256
  token_prefix      TEXT NOT NULL,                       -- first 10 chars for UI display
  token_type        TEXT NOT NULL CHECK (token_type IN ('user', 'team', 'organization')),
  owner_id          TEXT NOT NULL,                       -- user_id | team_id | org_id
  description       TEXT NOT NULL DEFAULT '',
  created_by        TEXT NOT NULL,
  expires_at        TEXT,                                -- NULL = non-expiring
  revoked_at        TEXT,
  last_used_at      TEXT,
  created_at        TEXT NOT NULL
) STRICT;

CREATE INDEX idx_api_tokens_owner ON api_tokens(token_type, owner_id) WHERE revoked_at IS NULL;

-- 5. Single-Use OAuth2 PKCE Auth Codes (login.v1; TTL 60s, deleted atomically on exchange)
CREATE TABLE oauth_pkce_codes (
  code_hash_sha256 TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  client_id        TEXT NOT NULL,
  code_challenge   TEXT NOT NULL,
  redirect_uri     TEXT NOT NULL,
  expires_at       INTEGER NOT NULL                      -- Unix epoch ms
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_oauth_pkce_expires ON oauth_pkce_codes(expires_at);

-- 6. Encryption Keyring Metadata (actual 256-bit keys live ONLY in Secrets Store)
-- Tracks both R2 SSE-C key slots ('state_ssec') and DO/D1 envelope KEK slots ('envelope_kek').
CREATE TABLE kek_keyring (
  kek_id               TEXT PRIMARY KEY,                 -- 'v1', 'v2' (envelope KEKs)
  secrets_store_slot   TEXT NOT NULL UNIQUE,             -- 'KEK_V1', 'KEK_V2'
  status               TEXT NOT NULL CHECK (status IN ('active', 'retiring', 'retired')),
  rotation_workflow_id TEXT,
  remaining_estimate   INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  retired_at           TEXT
) STRICT;

CREATE TABLE state_ssec_keyring (
  ssec_key_id          TEXT PRIMARY KEY,                 -- 'v1', 'v2' (R2 native SSE-C keys)
  secrets_store_slot   TEXT NOT NULL UNIQUE,             -- 'STATE_SSE_KEY_V1', 'STATE_SSE_KEY_V2'
  key_md5_b64          TEXT NOT NULL,                    -- RFC 1321 base64 MD5 matching R2 ssecKeyMd5
  status               TEXT NOT NULL CHECK (status IN ('active', 'retiring', 'retired')),
  rotation_workflow_id TEXT,
  remaining_estimate   INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  retired_at           TEXT
) STRICT;

-- 7. Self-Hosted TFC OIDC Issuer Signing Keys (RSA-2048/3072 private key envelope-encrypted)
CREATE TABLE oidc_signing_keys (
  kid                         TEXT PRIMARY KEY,          -- explicit JWS header `kid`
  alg                         TEXT NOT NULL DEFAULT 'RS256' CHECK (alg IN ('RS256')),
  public_jwk_json             TEXT NOT NULL,             -- served at /.well-known/jwks.json
  encrypted_private_key_b64   TEXT NOT NULL,             -- AES-256-GCM(DEK, pkcs8_der, AAD)
  envelope_json               TEXT NOT NULL,             -- {v, alg, kekId, wrappedDek, dataIv}
  kek_id                      TEXT NOT NULL REFERENCES kek_keyring(kek_id),
  status                      TEXT NOT NULL CHECK (status IN ('active', 'verify_only', 'retired')),
  created_at                  TEXT NOT NULL,
  rotated_at                  TEXT
) STRICT;

CREATE INDEX idx_oidc_keys_kek ON oidc_signing_keys(kek_id);

-- 8. Extensible OIDC Workload Identity Provider Templates (AWS, GCP, Anthropic, OpenAI, Custom)
CREATE TABLE oidc_provider_configs (
  provider_id         TEXT PRIMARY KEY,                  -- 'oidcp-01J...'
  name                TEXT NOT NULL UNIQUE,
  provider_kind       TEXT NOT NULL CHECK (provider_kind IN ('aws', 'gcp', 'anthropic', 'openai', 'custom')),
  audience            TEXT NOT NULL,
  env_var_name        TEXT NOT NULL DEFAULT 'TFC_WORKLOAD_IDENTITY_TOKEN',
  token_ttl_sec       INTEGER NOT NULL DEFAULT 3600,
  write_file_path     TEXT,                              -- e.g. '/dev/shm/tfc_oidc_token'
  custom_claims_json  TEXT NOT NULL DEFAULT '{}',
  scope_type          TEXT NOT NULL CHECK (scope_type IN ('global', 'project', 'workspace')),
  scope_id            TEXT,                              -- NULL when global
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
) STRICT;

-- 9. Compact Org Directory Indexes (Authoritative state lives in respective Noun DOs)
CREATE TABLE projects_directory (
  project_id      TEXT PRIMARY KEY,                      -- 'prj-01J...'
  name            TEXT NOT NULL UNIQUE,
  description     TEXT NOT NULL DEFAULT '',
  managed_by_iac  INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_iac IN (0, 1)),
  workspace_count INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;

CREATE TABLE repos_directory (
  repo_id                TEXT PRIMARY KEY,               -- 'repo-01J...'
  github_owner           TEXT NOT NULL,
  github_name            TEXT NOT NULL,
  github_installation_id TEXT NOT NULL,
  default_branch         TEXT NOT NULL DEFAULT 'main',
  webhook_secret_enc_b64 TEXT NOT NULL,                  -- Envelope-encrypted HMAC secret
  webhook_envelope_json  TEXT NOT NULL,
  kek_id                 TEXT NOT NULL REFERENCES kek_keyring(kek_id),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  UNIQUE (github_owner, github_name)
) STRICT;

CREATE INDEX idx_repos_kek ON repos_directory(kek_id);

CREATE TABLE workspaces_directory (
  workspace_id        TEXT PRIMARY KEY,                  -- 'ws-01J...'
  project_id          TEXT NOT NULL REFERENCES projects_directory(project_id),
  name                TEXT NOT NULL UNIQUE,
  description         TEXT NOT NULL DEFAULT '',
  execution_mode      TEXT NOT NULL DEFAULT 'remote' CHECK (execution_mode IN ('remote', 'local')),
  terraform_version   TEXT NOT NULL,
  auto_apply          INTEGER NOT NULL DEFAULT 0 CHECK (auto_apply IN (0, 1)),
  vcs_repo_id         TEXT REFERENCES repos_directory(repo_id),
  locked              INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  drift_status        TEXT NOT NULL DEFAULT 'unknown' CHECK (drift_status IN ('unknown', 'healthy', 'drifted', 'errored')),
  current_run_id      TEXT,
  current_run_status  TEXT,
  tags_json           TEXT NOT NULL DEFAULT '[]',        -- JSON array of lowercase/k:v tags
  managed_by_iac      INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_iac IN (0, 1)),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
) STRICT;

CREATE INDEX idx_ws_dir_project ON workspaces_directory(project_id, name);
CREATE INDEX idx_ws_dir_drift ON workspaces_directory(drift_status) WHERE drift_status = 'drifted';

CREATE TABLE workspace_tags (
  workspace_id TEXT NOT NULL REFERENCES workspaces_directory(workspace_id) ON DELETE CASCADE,
  tag_key      TEXT NOT NULL,                            -- supports Terraform 1.16+ uppercase key/value tags
  tag_value    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, tag_key, tag_value)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_ws_tags_lookup ON workspace_tags(tag_key, tag_value);

CREATE TABLE variable_sets_directory (
  varset_id   TEXT PRIMARY KEY,                          -- 'varset-01J...'
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  is_global   INTEGER NOT NULL DEFAULT 0 CHECK (is_global IN (0, 1)),
  priority    INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
) STRICT;

-- 10. Materialized Compact RBAC Lookup Index (authoritatively owned by ProjectDO/WorkspaceDO)
CREATE TABLE rbac_grants_index (
  grant_id          TEXT PRIMARY KEY,                    -- 'tpj-*' or 'tws-*'
  team_id           TEXT NOT NULL REFERENCES teams(team_id) ON DELETE CASCADE,
  scope_type        TEXT NOT NULL CHECK (scope_type IN ('project', 'workspace')),
  scope_id          TEXT NOT NULL,                       -- project_id or workspace_id
  access_preset     TEXT NOT NULL CHECK (access_preset IN ('read', 'plan', 'write', 'maintain', 'admin', 'custom')),
  custom_flags_json TEXT NOT NULL DEFAULT '{}',
  updated_at        TEXT NOT NULL,
  UNIQUE (team_id, scope_type, scope_id)
) STRICT;

CREATE INDEX idx_rbac_scope ON rbac_grants_index(scope_type, scope_id);
CREATE INDEX idx_rbac_team ON rbac_grants_index(team_id);

-- 11. Global Run Trigger DAG Edges (enables O(V+E) cycle check across workspaces on creation)
CREATE TABLE run_trigger_edges (
  trigger_id          TEXT PRIMARY KEY,                  -- 'rt-01J...'
  source_workspace_id TEXT NOT NULL REFERENCES workspaces_directory(workspace_id) ON DELETE CASCADE,
  target_workspace_id TEXT NOT NULL REFERENCES workspaces_directory(workspace_id) ON DELETE CASCADE,
  enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at          TEXT NOT NULL,
  UNIQUE (source_workspace_id, target_workspace_id),
  CHECK (source_workspace_id <> target_workspace_id)
) STRICT;

CREATE INDEX idx_run_triggers_source ON run_trigger_edges(source_workspace_id);

-- 12. Bounded Audit Manifest Pointer Table (~24 tiny rows/day = ~1.5 MB/year)
-- Actual immutable Audit Log JSONL.gz files ALWAYS live in R2 AUDIT_BUCKET!
CREATE TABLE audit_manifests (
  manifest_id    TEXT PRIMARY KEY,                       -- ULID
  partition_hour TEXT NOT NULL,                          -- 'YYYY/MM/DD/HH'
  r2_object_key  TEXT NOT NULL UNIQUE,                   -- 'audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz'
  event_count    INTEGER NOT NULL,
  byte_length    INTEGER NOT NULL,
  min_timestamp  TEXT NOT NULL,
  max_timestamp  TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  ssec_key_id    TEXT,                                   -- Optional R2 SSE-C key slot if SSE-C enabled on AUDIT_BUCKET
  ssec_key_md5   TEXT,
  created_at     TEXT NOT NULL
) STRICT;

CREATE INDEX idx_audit_manifests_time ON audit_manifests(min_timestamp, max_timestamp);
```

---

### 4.2 `ProjectDO` SQLite DDL (`project:<projectId>`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  project_id     TEXT NOT NULL UNIQUE,                   -- Identity pinning guard
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  managed_by_iac INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
) STRICT;

CREATE TABLE team_project_access (
  grant_id          TEXT PRIMARY KEY,                    -- 'tpj-01J...'
  team_id           TEXT NOT NULL UNIQUE,
  access_preset     TEXT NOT NULL CHECK (access_preset IN ('read', 'write', 'maintain', 'admin', 'custom')),
  custom_flags_json TEXT NOT NULL DEFAULT '{}',
  updated_at        TEXT NOT NULL
) STRICT;

CREATE TABLE attached_variable_sets (
  varset_id   TEXT PRIMARY KEY,
  attached_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE workspace_summaries (
  workspace_id       TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  locked             INTEGER NOT NULL DEFAULT 0,
  drift_status       TEXT NOT NULL DEFAULT 'unknown',
  current_run_id     TEXT,
  current_run_status TEXT,
  updated_at         TEXT NOT NULL
) STRICT;
```

---

### 4.3 `WorkspaceDO` SQLite DDL (`workspace:<workspaceId>`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  workspace_id               TEXT NOT NULL UNIQUE,       -- Identity pinning guard
  project_id                 TEXT NOT NULL,
  name                       TEXT NOT NULL,
  description                TEXT NOT NULL DEFAULT '',
  execution_mode             TEXT NOT NULL DEFAULT 'remote' CHECK (execution_mode IN ('remote', 'local')),
  terraform_version          TEXT NOT NULL,
  runner_instance_type       TEXT NOT NULL DEFAULT 'standard-1',
  auto_apply                 INTEGER NOT NULL DEFAULT 0,
  speculative_enabled        INTEGER NOT NULL DEFAULT 1,
  queue_all_runs             INTEGER NOT NULL DEFAULT 1,
  allow_destroy_plan         INTEGER NOT NULL DEFAULT 1,
  structured_run_output      INTEGER NOT NULL DEFAULT 1,
  working_directory          TEXT NOT NULL DEFAULT '',
  trigger_prefixes_json      TEXT NOT NULL DEFAULT '[]',
  vcs_repo_id                TEXT,
  vcs_branch                 TEXT,
  remote_state_sharing_mode  TEXT NOT NULL DEFAULT 'none' CHECK (remote_state_sharing_mode IN ('none', 'all', 'specific')),
  remote_state_consumer_ids  TEXT NOT NULL DEFAULT '[]',
  -- Authoritative State Head
  current_state_version_id   TEXT,
  current_serial             INTEGER NOT NULL DEFAULT 0,
  current_lineage            TEXT,
  write_ticket_seq           INTEGER NOT NULL DEFAULT 0, -- Monotonic write ticket for CAS/recovery
  refused_state_blocked      INTEGER NOT NULL DEFAULT 0, -- 1 when unresolved refused state exists
  managed_by_iac             INTEGER NOT NULL DEFAULT 0,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL
) STRICT;

-- Authoritative Single-Row Lock Table (mutated strictly inside transactionSync)
CREATE TABLE state_lock (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  lock_id      TEXT NOT NULL,
  owner_type   TEXT NOT NULL CHECK (owner_type IN ('user', 'run', 'team_token', 'org_token')),
  owner_id     TEXT NOT NULL,
  operation    TEXT NOT NULL,                            -- e.g. 'OperationTypeApply', 'manual-lock'
  run_id       TEXT,
  reason       TEXT NOT NULL DEFAULT '',
  write_ticket INTEGER NOT NULL,                         -- Invalidated on force-unlock!
  acquired_at  TEXT NOT NULL
) STRICT;

-- Immutable State Version Metadata Index (Raw .tfstate JSON lives ONLY in R2 STATE_BUCKET with SSE-C)
CREATE TABLE state_versions (
  state_version_id  TEXT PRIMARY KEY,                    -- 'sv-01J...'
  seq               INTEGER NOT NULL UNIQUE,             -- Strictly monotonic per workspace
  serial            INTEGER NOT NULL,
  lineage           TEXT NOT NULL,
  terraform_version TEXT NOT NULL DEFAULT '',
  resource_count    INTEGER NOT NULL DEFAULT 0,
  byte_length       INTEGER NOT NULL,                    -- Exact raw .tfstate JSON byte size
  md5               TEXT NOT NULL,                       -- Terraform Content-MD5 hex
  sha256            TEXT NOT NULL,
  r2_state_key      TEXT NOT NULL UNIQUE,                -- 'states/<wsId>/<serial>-<svId>.tfstate'
  r2_outputs_key    TEXT,                                -- 'states/<wsId>/<serial>-<svId>.outputs.json'
  ssec_key_id       TEXT NOT NULL,                       -- Secrets Store SSE-C slot ('v1', 'v2')
  ssec_key_md5      TEXT NOT NULL,                       -- R2 returned ssecKeyMd5 (verified on reads)
  origin_run_id     TEXT,
  restored_from_id  TEXT,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL
) STRICT;

CREATE INDEX idx_sv_serial ON state_versions(serial DESC);
CREATE INDEX idx_sv_ssec_key ON state_versions(ssec_key_id);

-- Refused-State Recovery Staging (Tofugraph PR #11 inspired quarantine; raw JSON in R2 SSE-C)
CREATE TABLE refused_state_staging (
  staging_id        TEXT PRIMARY KEY,                    -- 'stg-01J...'
  run_id            TEXT,
  reason            TEXT NOT NULL,                       -- 'lock_lost' | 'serial_mismatch' | 'runner_crash'
  attempted_serial  INTEGER NOT NULL,
  attempted_lineage TEXT NOT NULL,
  r2_quarantine_key TEXT NOT NULL UNIQUE,                -- 'recovery/<wsId>/<stagingId>.tfstate'
  ssec_key_id       TEXT NOT NULL,
  ssec_key_md5      TEXT NOT NULL,
  sha256            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reconciled', 'discarded')),
  resolved_by       TEXT,
  created_at        TEXT NOT NULL,
  resolved_at       TEXT
) STRICT;

-- FIFO Mutating Run Queue + Concurrent Speculative Run Tracking
CREATE TABLE run_queue (
  run_id               TEXT PRIMARY KEY,                 -- 'run-01J...'
  workflow_instance_id TEXT NOT NULL,
  is_speculative       INTEGER NOT NULL CHECK (is_speculative IN (0, 1)),
  queue_position       INTEGER,                          -- Monotonic FIFO rank; NULL for speculative runs
  status               TEXT NOT NULL CHECK (status IN ('queued', 'active', 'completed')),
  enqueued_at          TEXT NOT NULL,
  started_at           TEXT,
  completed_at         TEXT
) STRICT;

CREATE INDEX idx_run_queue_fifo ON run_queue(status, is_speculative, queue_position ASC);

-- Workspace-Scoped Variables (Sensitive values envelope-encrypted at rest)
CREATE TABLE workspace_variables (
  var_id          TEXT PRIMARY KEY,                      -- 'var-01J...'
  key             TEXT NOT NULL,
  category        TEXT NOT NULL CHECK (category IN ('terraform', 'env')),
  hcl             INTEGER NOT NULL DEFAULT 0 CHECK (hcl IN (0, 1)),
  sensitive       INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
  description     TEXT NOT NULL DEFAULT '',
  plaintext_value TEXT,                                  -- NULL when sensitive = 1
  ciphertext_b64  TEXT,                                  -- NULL when sensitive = 0
  envelope_json   TEXT,                                  -- {v, alg, kekId, wrappedDek, dataIv}
  kek_id          TEXT,                                  -- Indexed for KeyRotationWorkflow
  aad_context     TEXT,                                  -- 'tfclone:var:<wsId>:<varId>'
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (key, category)
) STRICT;

CREATE INDEX idx_ws_vars_kek ON workspace_variables(kek_id) WHERE kek_id IS NOT NULL;

CREATE TABLE attached_variable_sets (
  varset_id   TEXT PRIMARY KEY,
  attached_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE workspace_rbac_overrides (
  grant_id          TEXT PRIMARY KEY,                    -- 'tws-01J...'
  team_id           TEXT NOT NULL UNIQUE,
  access_preset     TEXT NOT NULL CHECK (access_preset IN ('read', 'plan', 'write', 'admin', 'custom')),
  custom_flags_json TEXT NOT NULL DEFAULT '{}',
  updated_at        TEXT NOT NULL
) STRICT;

CREATE TABLE run_trigger_edges (
  trigger_id          TEXT PRIMARY KEY,
  direction           TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  peer_workspace_id   TEXT NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL,
  UNIQUE (direction, peer_workspace_id)
) STRICT;

-- Drift Detection & Scheduled Run State (Terrakube rules)
CREATE TABLE drift_schedule_state (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  drift_enabled        INTEGER NOT NULL DEFAULT 0,
  drift_cron           TEXT,
  drift_status         TEXT NOT NULL DEFAULT 'unknown' CHECK (drift_status IN ('unknown', 'healthy', 'drifted', 'errored')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  auto_paused          INTEGER NOT NULL DEFAULT 0,
  last_drift_run_id    TEXT,
  last_checked_at      TEXT,
  next_drift_epoch_ms  INTEGER,
  scheduled_run_cron   TEXT,
  scheduled_auto_apply INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Pending R2 Orphan Deletion Queue (swept by OrphanSweepWorkflow after ULID grace period)
CREATE TABLE r2_orphan_gc_queue (
  orphan_id       TEXT PRIMARY KEY,                      -- ULID
  r2_key          TEXT NOT NULL UNIQUE,
  reason          TEXT NOT NULL,                         -- 'cas_conflict' | 'abandoned_upload'
  eligible_after  INTEGER NOT NULL,                      -- Unix epoch ms (created_at + 15 min)
  created_at      TEXT NOT NULL
) STRICT;
```

---

### 4.4 `RepoDO` SQLite DDL (`repo:<repoId>`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  repo_id                TEXT NOT NULL UNIQUE,           -- Identity pinning guard
  github_owner           TEXT NOT NULL,
  github_name            TEXT NOT NULL,
  github_installation_id TEXT NOT NULL,
  default_branch         TEXT NOT NULL DEFAULT 'main',
  updated_at             TEXT NOT NULL
) STRICT;

-- Internal Webhook Delivery Idempotency Window (pruned to last 10,000 rows or 7 days)
-- Strictly internal to ingress deduplication; delivery_id and payload digests are NEVER exposed in Web UI logs.
CREATE TABLE webhook_dedup (
  delivery_id    TEXT PRIMARY KEY,                       -- Internal X-GitHub-Delivery UUID dedup only
  received_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_webhook_dedup_time ON webhook_dedup(received_at_ms);

-- Simplified UI / API Webhook Delivery Log (lean projection: timestamp, repo/event, matched workspace, triggered run, status, latency)
-- Intentionally omits signature digests, delivery IDs, and changed-file lists!
CREATE TABLE webhook_delivery_log (
  log_id               TEXT PRIMARY KEY,                 -- ULID
  received_at_ms       INTEGER NOT NULL,                 -- Timestamp
  repo_full_name       TEXT NOT NULL,                    -- e.g. 'acme/infra-network'
  event_name           TEXT NOT NULL,                    -- e.g. 'pull_request.opened', 'push'
  matched_workspace_id TEXT,                             -- NULL when no workspace matched
  triggered_run_id     TEXT,                             -- NULL when no run was queued
  status               TEXT NOT NULL CHECK (status IN ('queued', 'ignored', 'rejected', 'error')),
  latency_ms           INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_webhook_log_time ON webhook_delivery_log(received_at_ms DESC);

-- Branch / Working-Dir / Path-Filter -> Target WorkspaceDO Routing Table
CREATE TABLE workspace_routes (
  workspace_id          TEXT PRIMARY KEY,
  branch                TEXT NOT NULL,                   -- Empty string = repo default branch
  working_directory     TEXT NOT NULL DEFAULT '',
  trigger_prefixes_json TEXT NOT NULL DEFAULT '[]',
  file_triggers_enabled INTEGER NOT NULL DEFAULT 1,
  speculative_enabled   INTEGER NOT NULL DEFAULT 1,
  auto_apply            INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT NOT NULL
) STRICT;

-- Active PR Speculative Run Tracking & PR Summary Comment Upsert State
CREATE TABLE pr_comments (
  pr_number         INTEGER PRIMARY KEY,
  github_comment_id INTEGER NOT NULL,
  head_sha          TEXT NOT NULL,
  updated_at        TEXT NOT NULL
) STRICT;

CREATE TABLE pr_speculative_runs (
  pr_number    INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  head_sha     TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  status       TEXT NOT NULL,
  add_count    INTEGER NOT NULL DEFAULT 0,
  change_count INTEGER NOT NULL DEFAULT 0,
  destroy_count INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (pr_number, workspace_id)
) STRICT, WITHOUT ROWID;

-- Commit Status Deduplication Cache (prevents redundant GitHub API rate-limit burn)
CREATE TABLE commit_status_cache (
  sha        TEXT NOT NULL,
  context    TEXT NOT NULL,                              -- e.g. 'tfclone/plan/payments-prod'
  digest     TEXT NOT NULL,                              -- SHA-256(state + target_url + description)
  posted_at  INTEGER NOT NULL,
  PRIMARY KEY (sha, context)
) STRICT, WITHOUT ROWID;
```

---

### 4.5 `RunDO` SQLite DDL (`run:<runId>`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  run_id                   TEXT NOT NULL UNIQUE,         -- Identity pinning guard ('run-01J...')
  workspace_id             TEXT NOT NULL,
  project_id               TEXT NOT NULL,
  configuration_version_id TEXT NOT NULL,                -- 'cv-01J...'
  plan_id                  TEXT NOT NULL,                -- 'plan-01J...'
  apply_id                 TEXT,                         -- 'apply-01J...' (NULL for speculative)
  workflow_instance_id     TEXT NOT NULL,
  trigger_source           TEXT NOT NULL CHECK (trigger_source IN ('cli', 'vcs', 'ui', 'api', 'drift', 'run_trigger')),
  message                  TEXT NOT NULL DEFAULT '',
  is_speculative           INTEGER NOT NULL DEFAULT 0,
  is_destroy               INTEGER NOT NULL DEFAULT 0,
  refresh_only             INTEGER NOT NULL DEFAULT 0,
  auto_apply               INTEGER NOT NULL DEFAULT 0,
  target_addrs_json        TEXT NOT NULL DEFAULT '[]',
  replace_addrs_json       TEXT NOT NULL DEFAULT '[]',
  cli_vars_json            TEXT NOT NULL DEFAULT '[]',   -- Run-specific -var overrides (non-sensitive or enc)
  -- State Machine Fields
  run_status               TEXT NOT NULL,                -- pending|plan_queued|planning|planned|planned_and_finished|confirmed|apply_queued|applying|applied|errored|discarded|canceled|force_canceled
  plan_status              TEXT NOT NULL DEFAULT 'pending',
  apply_status             TEXT NOT NULL DEFAULT 'pending',
  has_changes              INTEGER NOT NULL DEFAULT 0,
  resource_additions       INTEGER NOT NULL DEFAULT 0,
  resource_changes         INTEGER NOT NULL DEFAULT 0,
  resource_destructions    INTEGER NOT NULL DEFAULT 0,
  -- R2 Artifact Pointers & Digest Pins (Zero blobs in DO SQLite; R2 native SSE-C encrypted)
  config_r2_key            TEXT,                         -- 'configs/<cvId>.tar.gz'
  config_ssec_key_id       TEXT,
  plan_binary_r2_key       TEXT,                         -- 'plans/<runId>.tfplan'
  plan_binary_sha256       TEXT,                         -- Verified before apply!
  plan_json_r2_key         TEXT,                         -- 'plans/<runId>.json'
  plan_ssec_key_id         TEXT,
  plan_summary_json        TEXT,                         -- Secret-free redacted diff summary
  state_version_id         TEXT,                         -- Committed state version on apply
  base_state_serial        INTEGER,                      -- Stale-plan detection baseline
  -- Single-Run Scoped `tfc_exec_<runId>_<random>` Bearer Token (Option 2 Container backend "http")
  ephemeral_token_sha256   TEXT,
  ephemeral_token_phase    TEXT CHECK (ephemeral_token_phase IN ('plan', 'apply')),
  ephemeral_token_exp_ms   INTEGER,
  created_by               TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL
) STRICT;

-- Human Confirmation / Discard / Cancel Audit Trail
CREATE TABLE run_decisions (
  decision_id TEXT PRIMARY KEY,                          -- ULID
  action      TEXT NOT NULL CHECK (action IN ('confirm', 'discard', 'cancel', 'force_cancel', 'timeout_discard')),
  actor_id    TEXT NOT NULL,
  comment     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
) STRICT;

-- Hot Streaming Chunked Logs (Deleted immediately after flushPhaseLogToR2 succeeds!)
-- Supports WebSocket ?afterSeq= resumption AND CLI STX/ETX byte-offset log-read-url.
CREATE TABLE log_chunks (
  phase       TEXT NOT NULL CHECK (phase IN ('plan', 'apply')),
  seq         INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  chunk_data  BLOB NOT NULL,                             -- Bounded <= 64 KiB per chunk
  is_terminal INTEGER NOT NULL DEFAULT 0 CHECK (is_terminal IN (0, 1)),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (phase, seq)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_log_chunks_offset ON log_chunks(phase, byte_offset);

-- Cold R2 Archive Receipt (gzipped log + byte-offset line index for virtualized UI Range reads)
CREATE TABLE log_archives (
  phase            TEXT PRIMARY KEY CHECK (phase IN ('plan', 'apply')),
  r2_log_key       TEXT NOT NULL UNIQUE,                 -- 'logs/<runId>/<phase>.log.gz'
  r2_line_idx_key  TEXT NOT NULL UNIQUE,                 -- 'logs/<runId>/<phase>.lines.idx'
  total_raw_bytes  INTEGER NOT NULL,
  total_gz_bytes   INTEGER NOT NULL,
  total_lines      INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  flushed_at       TEXT NOT NULL
) STRICT;
```

---

### 4.6 `VariableSetDO` SQLite DDL (`varset:<varsetId>`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  varset_id   TEXT NOT NULL UNIQUE,                      -- Identity pinning guard
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_global   INTEGER NOT NULL DEFAULT 0,
  priority    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
) STRICT;

CREATE TABLE variables (
  var_id          TEXT PRIMARY KEY,                      -- 'var-01J...'
  key             TEXT NOT NULL,
  category        TEXT NOT NULL CHECK (category IN ('terraform', 'env')),
  hcl             INTEGER NOT NULL DEFAULT 0,
  sensitive       INTEGER NOT NULL DEFAULT 0,
  description     TEXT NOT NULL DEFAULT '',
  plaintext_value TEXT,
  ciphertext_b64  TEXT,
  envelope_json   TEXT,
  kek_id          TEXT,
  aad_context     TEXT,                                  -- 'tfclone:varset-var:<varsetId>:<varId>'
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (key, category)
) STRICT;

CREATE INDEX idx_varset_vars_kek ON variables(kek_id) WHERE kek_id IS NOT NULL;

CREATE TABLE scope_assignments (
  scope_type  TEXT NOT NULL CHECK (scope_type IN ('project', 'workspace')),
  scope_id    TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id)
) STRICT, WITHOUT ROWID;
```

---

### 4.7 `RunnerDO` SQLite DDL (`runner:<phase>:<runId>`)

> **Alarm Ownership Rule:** `RunnerDO` extends `@cloudflare/containers` `Container<Env>`, which owns the DO's single `alarm()` handler for `sleepAfter`. `RunnerDO` NEVER overrides `alarm()` and always calls `await this.destroy()` in `finally` after every phase.

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  run_id            TEXT NOT NULL,
  workspace_id      TEXT NOT NULL,
  phase             TEXT NOT NULL CHECK (phase IN ('plan', 'apply')),
  terraform_version TEXT NOT NULL,                       -- Pinned TF >1.17 (e.g. '1.17.2', '1.18.0') installed & SHA-256 verified on startup
  instance_type     TEXT NOT NULL,                       -- 'standard-1' .. 'standard-4'
  status            TEXT NOT NULL CHECK (status IN ('starting', 'running', 'succeeded', 'failed', 'canceled')),
  exit_code         INTEGER,
  recovery_key_enc  TEXT,                                -- Sealed per-apply fallback recovery key
  recovery_kek_id   TEXT,
  started_at        TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL,
  finished_at       TEXT
) STRICT;
```

---

### 4.8 `OrgHubDO` SQLite DDL (`org-hub:primary`)

Uses Cloudflare WebSocket Hibernation (`ctx.acceptWebSocket` + `ws.serializeAttachment` kept strictly under `< 2 KB`: `{ userId, teamIds, orgRole, rbacEpoch, lastHubSeq }`).

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE hub_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq    INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
) STRICT;

-- Bounded Rolling Catch-Up Buffer (pruned to latest 5,000 deltas; older reconnects do full snapshot)
CREATE TABLE delta_log (
  seq          INTEGER PRIMARY KEY,
  d1_bookmark  TEXT NOT NULL,
  entity_type  TEXT NOT NULL CHECK (entity_type IN ('project', 'workspace', 'run', 'variable_meta', 'drift', 'rbac')),
  scope_type   TEXT NOT NULL CHECK (scope_type IN ('org', 'project', 'workspace')),
  scope_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,                            -- Compact projection delta (< 4 KB)
  created_at   INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_delta_log_created ON delta_log(created_at);

CREATE TABLE revocation_epochs (
  target_type TEXT NOT NULL CHECK (target_type IN ('user', 'team')),
  target_id   TEXT NOT NULL,
  min_epoch   INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id)
) STRICT, WITHOUT ROWID;
```

---

### 4.9 `AuditSinkDO` SQLite DDL (`audit-sink:shard-0`)

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  pending_count   INTEGER NOT NULL DEFAULT 0,
  pending_bytes   INTEGER NOT NULL DEFAULT 0,
  oldest_event_ms INTEGER,
  flush_seq       INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Durable staging buffer flushed to immutable R2 JSONL.gz every 60s or 4 MiB / 5,000 events
CREATE TABLE pending_events (
  event_id     TEXT PRIMARY KEY,                         -- ULID (monotonic time-ordered)
  timestamp_ms INTEGER NOT NULL,
  event_json   TEXT NOT NULL,                            -- Single canonical JSON line
  byte_length  INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_pending_events_ts ON pending_events(timestamp_ms, event_id);

-- Idempotent Flush Journal (prevents duplicate R2 manifest rows on alarm retry)
CREATE TABLE flush_journal (
  flush_id       TEXT PRIMARY KEY,                       -- ULID
  partition_hour TEXT NOT NULL,
  r2_object_key  TEXT NOT NULL UNIQUE,
  event_count    INTEGER NOT NULL,
  max_event_id   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('r2_written', 'manifest_committed')),
  created_at     TEXT NOT NULL
) STRICT;
```

---

## 5. `WorkspaceDO` Lock, CAS State Machine & Option 2 Container State Path

Terraform state corruption happens when two concurrent writers interleave across async I/O, when container runners bypass the lock/CAS coordinator, or when an HTTP error misleads the Terraform CLI into thinking state is empty. `WorkspaceDO` is the **sole atomic lock & `serial`/`lineage` CAS authority** for BOTH external `cloud {}` CLI/UI operations AND in-container Terraform runs.

### 5.1 Option 2 Container State Path (`backend "http"` -> `WorkspaceDO` -> R2 SSE-C)

Inside `RunnerDO`'s ephemeral microVM, stock HashiCorp `terraform >1.17` executes with an injected `tfclone_backend_override.tf` (stripping any `cloud {}` block from the temporary working copy) configured with Terraform's built-in `backend "http"`:

```hcl
# Generated exclusively inside ephemeral container /work/tfclone_backend_override.tf
terraform {
  backend "http" {
    address        = "https://tf.example.internal/internal/state/ws-01J..."
    lock_address   = "https://tf.example.internal/internal/state/ws-01J.../lock"
    unlock_address = "https://tf.example.internal/internal/state/ws-01J.../unlock"
    lock_method    = "POST"
    unlock_method  = "DELETE"
    # Authenticated via Authorization: Bearer tfc_exec_<runId>_<random>
    # injected strictly via TF_HTTP_* environment variables on the terraform subprocess
  }
}
```

**Security & Operational Guarantees of Option 2:**
1. **Zero R2 Credentials & Zero Encryption Keys in the Container:** The container microVM NEVER receives R2 API credentials, `STATE_SSE_KEY_V*`, or `KEK_V*`. It authenticates solely with a single-run, phase-scoped `tfc_exec_` Bearer token (`plan` = read + lock ONLY, state `POST` rejected `403`; `apply` = read + lock + write), revoked immediately when the phase terminates.
2. **Unified Lock & CAS Authority + Live Mid-Apply Checkpoints:** Because stock `terraform` issues standard `POST /lock`, `GET`, `POST` (including periodic mid-apply state persistence checkpoints during long applies!), and `DELETE /unlock` calls directly through our Worker -> `WorkspaceDO` -> `STATE_BUCKET`, `WorkspaceDO` enforces identical lock ownership, `write_ticket`, `lineage`, and monotonic `serial` rules across local CLI runs, remote container runs, and UI rollbacks — while emitting real-time lock/serial deltas to `OrgHubDO` and immutable audit events to `AuditSinkDO` -> R2!
3. **Standard HTTP Verbs (`POST`/`DELETE`):** Configuring `lock_method = "POST"` and `unlock_method = "DELETE"` avoids WebDAV `LOCK`/`UNLOCK` proxy quirks across Cloudflare's edge.

### 5.2 Non-Negotiable Refusal Invariants

1. **Auth Refusal Invariant (`401`/`403`, NEVER `404`/`204`):** Unauthorized requests, unknown workspace names, or insufficient RBAC on state endpoints ALWAYS return `401 Unauthorized` or `403 Forbidden` — NEVER `404` or `204` (Terraform interprets `404`/`204` as "brand-new empty state" and plans to recreate all infrastructure!).
2. **Missing Blob Invariant (`500`, NEVER Empty State):** If `WorkspaceDO` has a committed `current_state_version_id` row but `STATE_BUCKET.get(r2Key, { ssecKey })` returns `null` or fails SSE-C verification, the server MUST return `500 Internal Server Error` and NEVER synthesize an empty state.
3. **Zero Parse-Error Secret Leakage:** Malformed state JSON or plan JSON parse errors return fixed static error messages (`"Invalid Terraform state JSON payload"`) and NEVER quote raw input substrings.

### 5.3 Upload-First R2 SSE-C + Synchronous `transactionSync()` CAS Flow

```mermaid
sequenceDiagram
    participant Caller as External CLI / Container (tfc_exec_ backend http)
    participant Edge as Edge Worker (Secrets Store ssecKey)
    participant WDO as WorkspaceDO (SQLite)
    participant R2 as R2 STATE_BUCKET (Native SSE-C)
    participant Hub as OrgHubDO + AuditSinkDO

    Caller->>Edge: POST raw .tfstate JSON (Content-MD5, lock_id, serial, lineage)
    Edge->>WDO: prepareStateUpload(lockId, expectedSerial, lineage)
    WDO-->>Edge: WriteTicket { ticket, svId, r2Key, headSerial, headLineage }
    Note over Edge,R2: Stream raw .tfstate JSON directly to R2 with native SSE-C (zero custom framing)
    Edge->>R2: PUT r2Key (raw JSON stream, { ssecKey, onlyIf: { etagDoesNotMatch: "*" } })
    R2-->>Edge: R2Object { etag, ssecKeyMd5 }
    Edge->>WDO: commitStateVersion(ticket, svId, r2Key, ssecKeyId, ssecKeyMd5, md5, sha256, serial, lineage)
    Note over WDO: Synchronous ctx.storage.transactionSync()
    alt Lock valid AND ticket active AND lineage matches AND serial > current_serial
        WDO->>WDO: INSERT state_versions + UPDATE meta head
        WDO-->>Hub: Publish serial/state delta + AuditEvent
        WDO-->>Edge: 201 Created { stateVersion }
    else Same serial AND identical SHA-256 (HTTP retry)
        WDO-->>Edge: 200 OK { idempotent: true, deleteCandidate: r2Key }
        Edge->>R2: DELETE r2Key
    else CAS Conflict (lock lost / stale serial / lineage mismatch)
        WDO-->>Edge: 409 Conflict / 423 Locked { conflictReason }
        alt Apply already mutated cloud infra (runner recovery path)
            Edge->>WDO: stageRefusedState(r2Key -> quarantine, ssecKeyId, ssecKeyMd5, reason)
            WDO->>WDO: INSERT refused_state_staging + SET refused_state_blocked = 1
        else Normal client conflict
            Edge->>R2: DELETE r2Key (or enqueue WorkspaceDO.r2_orphan_gc_queue)
        end
    end
```

#### State Download Path (`307` Redirect + Zero SSE-C Key Exposure)
Because R2 native SSE-C requires the `ssecKey` on every read and external Terraform CLI clients do not supply customer SSE-C headers on `307` redirects to S3/R2, `hosted-state-download-url` returns a `307 Temporary Redirect` to our Worker's short-lived HMAC-signed route (`/signed/{sig.exp}/state/{wsId}/{svId}`). Go's HTTP client strips `Authorization: Bearer` on the `307` hop, and the Worker streams `env.STATE_BUCKET.get(r2Key, { ssecKey })` directly to the response body with zero isolate buffering and zero SSE-C key exposure!

### 5.4 Locking & Write-Ticket Semantics

| Operation | Preconditions Checked Inside `transactionSync()` | Outcome |
| :--- | :--- | :--- |
| **`acquireLock(lockId)`** | No lock exists -> insert `state_lock`, increment `meta.write_ticket_seq`, return new `write_ticket`, push lock delta to `OrgHubDO` + `AuditSinkDO`.<br>Lock exists with **same `lock_id`** -> idempotent `200 OK` (protects against lost network ACKs).<br>Lock exists with **different `lock_id`** -> `423 Locked` returning current holder JSON. | `200` / `423` |
| **`releaseLock(lockId)`** | Lock exists and `state_lock.lock_id === lockId` -> `DELETE FROM state_lock`, push unlock delta.<br>Lock exists with different `lock_id` -> `409 Conflict`.<br>No lock exists -> idempotent `200 OK`. | `200` / `409` |
| **`forceUnlock()`** | Requires `lock_unlock` permission + audit reason. Deletes `state_lock` AND **increments `meta.write_ticket_seq`** so any zombie runner still holding the previous `write_ticket` receives `409 lock-lost` if it attempts to push state later! | `200` |
| **`commitStateVersion()`** | 1. Reject `423` if `meta.refused_state_blocked === 1` (operator must reconcile staged state first).<br>2. If locked: caller MUST supply matching `lock_id` AND `write_ticket === state_lock.write_ticket` (else `423` or `409 lock-lost`).<br>3. If `current_lineage !== null`: `lineage` MUST match exactly (else `409`).<br>4. If `serial === current_serial && sha256 === current.sha256`: idempotent `200`.<br>5. Else `serial` MUST be `> current_serial` (else `409 stale-serial`). | `201` / `200` / `409` / `423` |

### 5.5 Non-Destructive Rollback, Orphan Sweep & Refused-State Recovery

1. **Non-Destructive Rollback (`restoreStateVersion(targetSvId)`):**
   - Refuses with `423 Locked` if the workspace is currently locked or has unresolved refused state.
   - Reads the historical raw `.tfstate` JSON via `STATE_BUCKET.get(target.r2_state_key, { ssecKey: resolveSsecKey(target.ssec_key_id) })`, verifies its `sha256`, rewrites **only** the top-level `"serial"` field to `Math.max(target.serial, meta.current_serial) + 1`, writes the new immutable raw `.tfstate` object to `STATE_BUCKET.put(newKey, body, { ssecKey: activeSsecKey, onlyIf: { etagDoesNotMatch: "*" } })`, and commits via `transactionSync()` recording `restored_from_id = targetSvId`. Full audit and state version history are preserved untouched.
2. **Orphan Sweep (`r2_orphan_gc_queue` + `OrphanSweepWorkflow`):**
   - If a CAS commit fails (or an idempotent retry uploaded a duplicate key), the Edge Worker attempts immediate `STATE_BUCKET.delete(r2Key)`.
   - If immediate deletion fails transiently, the key is inserted into `WorkspaceDO.r2_orphan_gc_queue` with `eligible_after = now + 15 minutes` (the ULID grace period ensures in-flight uploads are never swept). `OrphanSweepWorkflow` runs hourly (`"17 * * * *"`), deletes eligible R2 keys, and calls `ackOrphanGcKeys()`.
3. **Interrupted-Run & Refused-State Staging:**
   - If an `apply` finishes mutating cloud infrastructure inside `RunnerDO` but `POST /internal/state/:wsId` is refused (`409 lock-lost`, serial mismatch, or runner interruption), `runner-daemon` captures `errored.tfstate` and posts it to the staging endpoint, which writes raw JSON to `STATE_BUCKET` at `recovery/<wsId>/<stagingId>.tfstate` with active SSE-C `ssecKey` and calls `WorkspaceDO.stageRefusedState()`.
   - `WorkspaceDO` sets `meta.refused_state_blocked = 1`, halting further applies until a workspace admin inspects the **server-computed redacted diff** against `current_state_version_id` and executes either:
     - `reconcileStagedState(stagingId, "commit")` — bumps `serial = current_serial + 1` and commits the recovered state cleanly, clearing `refused_state_blocked`; or
     - `reconcileStagedState(stagingId, "discard")` — marks staged state discarded (audited) and clears `refused_state_blocked`.

---

## 6. Cryptography: Unified Hybrid Post-Quantum Encryption (`X-Wing`), Per-Object R2 SSE-C, v1.1 Rotation Readiness & Operator CLI Break-Glass Recovery

All encryption across `tfclone` is standardized on **Hybrid Post-Quantum Key Wrapping (`X-Wing`: `ML-KEM-768 + X25519`, IETF `draft-connolly-cfrg-xwing-kem` / NIST FIPS 203 + RFC 7748)** paired with **256-bit symmetric AEAD (`AES-256-GCM` / R2 AES-256 SSE-C, 128-bit post-quantum security against Grover's algorithm)**, plus Cloudflare Edge TLS 1.3 **`X25519MLKEM768`** in transit.

### 6.1 Hybrid PQ Root Key Hierarchy & Secrets Store Layout (65 KB / 100-Secret Quota)

Cloudflare Secrets Store (Beta) enforces a **65,536-byte (65 KB) max secret size** and **100 secrets per account (1 store per account)**. To protect all at-rest data against Harvest-Now-Decrypt-Later (HNDL) threats while keeping v1.0 operationally lean (consuming just **1 Secrets Store slot** in v1.0):

- **Single Active Private Decapsulation Seed in v1.0 (`PQ_KEK_PRIV_V1`):** Stores a cryptographically random **32-byte X-Wing master seed** (`44 bytes` base64), which deterministically expands via SHAKE256 into an `ML-KEM-768` private decapsulation key (`2,400 B`) + `X25519` private scalar (`32 B`). Every encrypted record retains its `pq_kek_id` column (`'v1'`) so adding `PQ_KEK_PRIV_V2` and automated rotation in **Post-1.0 (v1.1)** requires **zero database schema migrations or breaking changes**. A Secrets Store slot is **never** overwritten in place while active records still reference it.
- **Public Encapsulation Keys in D1 (`pq_kek_keyring`):** The corresponding public hybrid key (`pk_mlkem768 [1,184 B] || pk_x25519 [32 B] = 1,216 bytes`) is stored publicly in D1 (cached in-memory per isolate & replicated globally).
  - **Asymmetric Security Win:** Write paths (`WorkspaceDO` committing new state versions, `VariableSetDO` writing sensitive variables, `AuditSinkDO` encrypting audit segments) need **ONLY the public hybrid key** to encapsulate fresh 256-bit keys — they never even touch private decapsulation keys from Secrets Store!
- **Runtime Implementation (`packages/crypto/src/hybrid-kem.ts`):**
  - **Production (`workerd`):** Native C++ `crypto.subtle` enabled by `compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"]` (`ML-KEM-768` `encapsulateBits` / `decapsulateBits` + `X25519` `deriveBits` + X-Wing `SHA3-256` combiner + `AES-256-GCM`) — zero WASM cold-start overhead.
  - **Portable Core & Offline Break-Glass CLI (`tools/recovery-cli`):** Audited `@noble/post-quantum/hybrid.js` (`xwing`) producing byte-identical ciphertexts, shared secrets, and seeds across Node/macOS/Linux.

### 6.2 Hybrid PQ Envelope Format (`HybridPqWrappedKey`)

Every encrypted object in the system — whether a **per-version R2 SSE-C state key** or a **DO SQLite / D1 secret DEK** — uses the exact same Hybrid PQ wrapping envelope:

```typescript
export interface HybridPqWrappedKey {
  readonly v: 1;
  readonly kem: "X-Wing-MLKEM768-X25519"; // NIST FIPS 203 + RFC 7748
  readonly aead: "A256GCM";               // 256-bit symmetric (128-bit PQ security)
  readonly pqKekId: string;               // e.g. "v1" -> PQ_KEK_PRIV_V1 / pk in D1 pq_kek_keyring
  readonly kemCtB64: string;              // 1,120 bytes: mlkem768_ct (1,088 B) || x25519_eph_pk (32 B)
  readonly wrapIvB64: string;             // 12-byte random GCM IV
  readonly wrappedKeyB64: string;         // 48 bytes: AES-256-GCM(ss, iv, raw32ByteKey, aad)
}
```

- **Context-Bound AAD:** Every wrap binds `AAD = UTF8("tfclone:pq-wrap:" + pqKekId + ":" + context)` so a wrapped key cannot be transplanted across workspaces, state versions, or secret rows:
  - R2 state/outputs/plan SSE-C key: `r2-ssec:<workspaceId>:<objectId>`
  - Workspace variable DEK: `var:<workspaceId>:<varId>`
  - Variable Set variable DEK: `varset-var:<varsetId>:<varId>`
  - OIDC RSA signing key DEK: `oidc-key:<kid>`
  - Repo webhook secret DEK: `repo-secret:<repoId>`
  - R2 Audit segment SSE-C key: `audit-ssec:<partitionHour>:<flushUlid>`

### 6.3 Per-Object R2 Native SSE-C (`ssecKey`) Wrapped by Hybrid PQ KEM

**No custom application-layer streaming chunked AEAD framing (no custom binary header or sidecar envelope) is used on R2 blobs.** Instead, every raw `.tfstate` JSON object (and `.outputs.json`, `.tfplan`, `.tar.gz`, and `.jsonl.gz` audit segment) receives a **fresh random 32-byte (256-bit) `ssecKey`** generated at write time:

1. **Write Path (Public-Key Only — Zero Secrets Store Read):**
   - Generate `rawSsecKey = crypto.getRandomValues(new Uint8Array(32))`.
   - Stream raw `.tfstate` JSON directly into R2 via native SSE-C: `env.STATE_BUCKET.put(key, body, { ssecKey: rawSsecKey, onlyIf: { etagDoesNotMatch: "*" } })` (zero Worker memory buffering; Cloudflare R2 never persists `rawSsecKey`).
   - Encapsulate `rawSsecKey` against `PQ_KEK_PUB_V*` (`X-Wing` -> `HybridPqWrappedKey`), discard `rawSsecKey` from memory, and persist `(pq_wrapped_ssec_key, pq_kek_id, ssec_key_md5)` inside `WorkspaceDO.state_versions` (`transactionSync()`).
2. **Read Path:**
   - Fetch `PQ_KEK_PRIV_V*` from Secrets Store (cached per isolate TTL), decapsulate `HybridPqWrappedKey` with context AAD to recover the 32-byte `rawSsecKey`, verify `ssecKeyMd5`, and stream `new Response(obj.body)` zero-copy from `env.STATE_BUCKET.get(key, { ssecKey: rawSsecKey })`.

```typescript
// apps/control-plane/src/adapters/r2-ssec-store.ts
export async function putStateWithPqSsec(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream | ArrayBuffer,
  pqPubKey: Uint8Array,   // 1,216B X-Wing public key from D1 pq_kek_keyring
  pqKekId: string,
  aadContext: string,     // e.g. "r2-ssec:ws-01J...:sv-01J..."
  contentType = "application/json",
): Promise<{ etag: string; ssecKeyMd5: string; size: number; wrappedKey: HybridPqWrappedKey }> {
  const rawSsecKey = crypto.getRandomValues(new Uint8Array(32));
  const obj = await bucket.put(key, body, {
    ssecKey: rawSsecKey,
    onlyIf: { etagDoesNotMatch: "*" }, // Write-once immutability guarantee
    httpMetadata: { contentType },
  });
  if (!obj || !obj.ssecKeyMd5) {
    throw new Error(`R2 SSE-C write rejected or missing ssecKeyMd5 for key ${key}`);
  }
  const wrappedKey = await hybridKemWrapKey(pqPubKey, pqKekId, rawSsecKey, aadContext);
  rawSsecKey.fill(0); // Scrub ephemeral key bytes
  return { etag: obj.etag, ssecKeyMd5: obj.ssecKeyMd5, size: obj.size, wrappedKey };
}
```

**Why Per-Object Hybrid-PQ-Wrapped R2 SSE-C Is Strictly Superior:**
- **Zero Custom R2 Crypto Framing & Zero Buffering:** Multi-hundred-MB raw `.tfstate` JSON streams zero-copy through `workerd` while encrypted at rest in R2 under unique per-version 256-bit keys.
- **Full Post-Quantum Security End-to-End:** Compromising either classical elliptic curves (`X25519`) OR lattice math (`ML-KEM-768`) alone reveals nothing; the underlying R2 AES-256 cipher provides 128-bit PQ security.
- **Write-Only Encryption for Writers:** `WorkspaceDO` and `AuditSinkDO` never need private decryption keys just to write state or audit records.
- **Zero-R2-Rewrite Key Rotation:** Rotating `PQ_KEK_PRIV_V1 -> PQ_KEK_PRIV_V2` never has to download or re-upload terabytes of R2 state blobs!

### 6.4 Post-1.0 (v1.1) Deferred: Single-Track Zero-Downtime `KeyRotationWorkflow` (`PQ_KEK_V1` -> `PQ_KEK_V2`)

> **v1.0 Scope Cutline:** Automated Secrets Store KEK / Hybrid PQ key rotation (`KeyRotationWorkflow` and any rotation UI) is **deferred out of v1.0 into Post-1.0 (v1.1)**. In v1.0, `tfclone` operates with the single active `PQ_KEK_PRIV_V1` slot while persisting the `pq_kek_id` column across all D1 and DO SQLite tables (`state_versions`, `refused_state_staging`, `workspace_variables`, `variables`, `oidc_signing_keys`, `repos_directory`, and audit manifests). When `KeyRotationWorkflow` ships in v1.1, enabling rotation requires **zero database schema migrations or breaking changes**:

1. **Operator Pre-Step (v1.1):** Generate a new 32-byte X-Wing seed `tfclone-pq-kek-priv-v2` in Secrets Store, insert its 1,216-byte public key into D1 `pq_kek_keyring`, and deploy with `ACTIVE_PQ_KEK_ID = "v2"` (keeping `PQ_KEK_PRIV_V1` and `PQ_KEK_PRIV_V2` both bound). All **new** writes immediately encapsulate under `PQ_KEK_PUB_V2`.
2. **Unified Re-Encapsulation Fan-Out (`concurrency.limit = 1`, v1.1):**
   - **D1 Org Secrets:** Decapsulate with `PQ_KEK_PRIV_V1` and re-encapsulate under `PQ_KEK_PUB_V2` for `oidc_signing_keys` and `repos_directory` rows where `pq_kek_id = 'v1'`.
   - **`VariableSetDO`s:** Batches of 25 calling `VariableSetDO.rekeyPqBatch("v1", "v2")` inside `transactionSync()`.
   - **`WorkspaceDO`s:** Batches calling `WorkspaceDO.rekeyPqBatch("v1", "v2", cursor, 100)` inside `transactionSync()` — re-wrapping **both** `workspace_variables` DEKs **and** `state_versions` / `refused_state_staging` 32-byte `ssecKey`s in place without touching a single byte in R2!
   - **Audit Manifests (`AUDIT_BUCKET`):** Re-wraps per-segment `ssecKey` headers in daily `_manifest.json` indexes where `pq_kek_id = 'v1'`.
3. **Verification Gate (v1.1):** Verifies `COUNT(*) WHERE pq_kek_id = 'v1' == 0` across D1, all `VariableSetDO`s, and all `WorkspaceDO`s -> marks `pq_kek_keyring['v1'].status = 'retired'` and emits `pq_kek.rotation.completed` to `AuditSinkDO`.

---

### 6.5 Hybrid-PQ Break-Glass Offline R2 State Recovery (Operator CLI / Runbook Only)

> **UI Boundary:** Break-Glass R2 recovery is strictly an **operator CLI and runbook procedure** — it is **never** surfaced in the Web UI.

Because raw `.tfstate` JSON lives directly in R2 under native SSE-C (`ssecKey`), break-glass recovery requires **ZERO running Workers, ZERO D1, ZERO Durable Objects, and ZERO custom binary state decryption**:

#### Prerequisites (Secured at Day-0 Bootstrap)
1. Offline break-glass copy of the active 32-byte X-Wing master seed (`PQ_KEK_PRIV_Vx`, 44 bytes base64) stored in the operator's hardware vault.
2. Cloudflare R2 S3 API credentials with read access to `STATE_BUCKET`.
3. Each `platform-bootstrap` state commit writes a tiny sidecar metadata object `states/<wsId>/<serial>-<svId>.pqkey.json` containing its `HybridPqWrappedKey` envelope right alongside the `.tfstate` object in R2 (so recovery works even if `WorkspaceDO` is completely unreachable!).

#### Recovery Flow (Decapsulate 32-Byte `ssecKey` -> Stock `aws s3api` or Stock `terraform`)

```bash
# 1. Decapsulate the latest platform-bootstrap 32-byte R2 ssecKey offline using X-Wing (@noble/post-quantum)
#    (Or run `tfclone recovery pull-state --bucket tfclone-state --workspace-id ... --pq-seed-file ...` in one step)
SSEC_KEY_B64="$(tfclone recovery unwrap-ssec-key \
  --bucket tfclone-state \
  --key "states/${BOOTSTRAP_WORKSPACE_ID}/42-sv-01J....pqkey.json" \
  --pq-seed-file /Volumes/SecureVault/tfclone-pq-kek-priv-v2.b64)"
SSEC_KEY_MD5="$(printf '%s' "$SSEC_KEY_B64" | base64 -d | openssl dgst -md5 -binary | base64)"

# 2. Download raw plaintext terraform.tfstate directly from R2 via standard S3 SSE-C headers
aws s3api get-object \
  --endpoint-url "https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com" \
  --bucket "tfclone-state" \
  --key "states/${BOOTSTRAP_WORKSPACE_ID}/42-sv-01J....tfstate" \
  --sse-customer-algorithm AES256 \
  --sse-customer-key "$SSEC_KEY_B64" \
  --sse-customer-key-md5 "$SSEC_KEY_MD5" \
  ./infra/bootstrap/terraform.tfstate
chmod 0600 ./infra/bootstrap/terraform.tfstate
```

Operators can equally pass the decapsulated `$SSEC_KEY_B64` directly into stock Terraform `backend "s3" { sse_customer_key = "..." }` against R2, apply the Access/Worker fix locally, restore `cloud {}` in `infra/bootstrap/backend.tf`, and run `terraform init -migrate-state`.

---

## 7. Unbounded Append-Only Data -> R2 & Audit Log Archival Pipeline

### 7.1 Bounded vs. Unbounded Data Placement Policy

| Dataset | Growth Profile | Authoritative Store | Key / Layout & Encryption |
| :--- | :--- | :--- | :--- |
| Users, Teams, RBAC, Tokens, OIDC Keys, Directory | **Bounded** (<50 MB) | **D1** (Read Replication) | Relational; small secrets AES-256-GCM envelope-encrypted (`KEK_V*`) |
| Active Locks, Queues, State Index, Hot Run Logs | **Bounded per Noun** | **Noun DO SQLite** | Sensitive vars envelope-encrypted (`KEK_V*`); hot logs purged post-flush |
| **State Blobs & Parsed Outputs** | **Unbounded (TB+)** | **R2 (`STATE_BUCKET`)** | `states/<wsId>/<serial>-<svId>.tfstate` + `.outputs.json` (**R2 native SSE-C**, write-once) |
| **Refused-State Quarantine Blobs** | **Bounded / Ephemeral** | **R2 (`STATE_BUCKET`)** | `recovery/<wsId>/<stagingId>.tfstate` (**R2 native SSE-C**) |
| **Audit Logs** | **Unbounded (TB+)** | **R2 (`AUDIT_BUCKET`)** | `audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz` (immutable WORM, optional SSE-C) |
| **Historical Run Logs + Line Indexes** | **Unbounded (TB+)** | **R2 (`ARTIFACTS_BUCKET`)** | `logs/<runId>/<phase>.log.gz` + `.lines.idx` (Range-fetched by UI) |
| **Plan Binaries & Plan JSON** | **Unbounded (TB+)** | **R2 (`ARTIFACTS_BUCKET`)** | `plans/<runId>.tfplan` + `plans/<runId>.json` (**R2 native SSE-C**, 90d TTL) |
| **Config Tarballs** | **Unbounded (TB+)** | **R2 (`ARTIFACTS_BUCKET`)** | `configs/<cvId>.tar.gz` (**R2 native SSE-C**, 90d TTL) |
| **Webhook Delivery Archives** | **Unbounded** | **R2 (`ARTIFACTS_BUCKET`)** | `webhooks/<repoId>/YYYY/MM/DD/<deliveryId>.json.gz` (optional, 30d TTL) |

### 7.2 Async Buffered Audit Log Pipeline (`AuditSinkDO` -> R2 `AUDIT_BUCKET`)

Every security-relevant action (login, token creation/revocation, RBAC change, lock/unlock/force-unlock, state download/push/rollback/reconcile, run approval/discard/force-cancel, variable mutation, key rotation) emits an immutable `AuditEvent`:

```typescript
export interface AuditEvent {
  readonly event_id: string;        // ULID (monotonic time-ordered)
  readonly timestamp: string;       // ISO-8601 UTC
  readonly actor_type: "user" | "team_token" | "org_token" | "ephemeral_run" | "system";
  readonly actor_id: string;
  readonly actor_ip_hash: string;   // SHA-256(orgSalt + clientIp)
  readonly action: string;          // e.g. "workspace.state.rollback", "token.revoked"
  readonly resource_type: string;   // e.g. "workspace", "run", "api_token", "state_ssec_key", "kek"
  readonly resource_id: string;
  readonly project_id: string | null;
  readonly workspace_id: string | null;
  readonly request_id: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly metadata: Record<string, string | number | boolean | null>; // Strictly secret-free!
}
```

#### Ingestion, Buffering & Immutable Flush Lifecycle
1. **Emit:**
   - High-severity security mutations (token create/revoke, RBAC grant/revoke, force-unlock, state commit/rollback, key rotation) **`await`** `AuditSinkDO.ingest([event])` before returning HTTP `200` so the event is durably committed to `AuditSinkDO` SQLite.
   - High-frequency read audit events (e.g., state download, variable read) emit via `ctx.waitUntil(auditSink.ingest([event]))` to add zero request latency.
2. **Buffer & Alarm Scheduling:**
   - `AuditSinkDO.ingest()` inserts rows synchronously into `pending_events` and increments `meta.pending_count` / `meta.pending_bytes`.
   - Schedules a DO alarm for `now + 60_000 ms` (if none set), OR triggers an immediate flush when `pending_bytes >= 4 MiB` or `pending_count >= 5_000`.
3. **Immutable R2 Flush (`flushBatch()`):**
   - Groups `pending_events` by UTC partition hour (`YYYY/MM/DD/HH`).
   - Serializes each partition group to canonical NDJSON, pipes through `CompressionStream("gzip")`, and computes `sha256`.
   - Writes write-once object to `AUDIT_BUCKET` at `audit/YYYY/MM/DD/HH/<flushUlid>.jsonl.gz` (`onlyIf: { etagDoesNotMatch: "*" }`, with optional R2 native SSE-C `ssecKey`) and records `flush_journal.status = 'r2_written'`.
   - Appends the new object summary to the daily index `audit/YYYY/MM/DD/_manifest.json` in `AUDIT_BUCKET` and inserts **one** tiny pointer row into D1 `audit_manifests` (`first-primary`).
   - Marks `flush_journal.status = 'manifest_committed'` and deletes flushed rows from `pending_events`.
4. **Querying & Future Cloudflare Basin / R2 Iceberg SQL Compatibility:**
   - **UI / API Queries (`GET /api/v2/audit-trail?since=...&until=...`):** Merges hot un-flushed events from `AuditSinkDO.queryRecentHot()` with historical R2 objects pruned via D1 `audit_manifests WHERE max_timestamp >= :since AND min_timestamp <= :until`, streaming and decompressing matching `.jsonl.gz` objects on the fly.
   - **Zero-Friction Upgrade Path to Cloudflare Basin (R2 Iceberg + Basin SQL):** Because every audit record has a strict flat schema and lands as time-partitioned immutable JSONL (`YYYY/MM/DD/HH/`), enabling **Cloudflare Basin Pipelines -> Basin Catalog (Iceberg) -> Basin SQL** for ad-hoc multi-year SQL analytics requires only adding a Pipeline sink alongside (or replacing the R2 writer inside) `AuditSinkDO` — zero changes to any domain actor or event producer.

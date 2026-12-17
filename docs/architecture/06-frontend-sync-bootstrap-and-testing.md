# Architecture 06: Frontend Real-Time Sync, Self-Hosting Bootstrap & 3-Tier Verification Strategy

**Document:** `docs/architecture/06-frontend-sync-bootstrap-and-testing.md`  
**Status:** Engineering Design (v1.0 Implementation-Ready)  
**Last Updated:** December 16, 2026  
**Target Stack:** TanStack Start + `@cloudflare/vite-plugin`, TanStack DB (`@tanstack/react-db`), `@tanstack/react-virtual`, Cloudflare Workers / Noun Durable Objects / D1 Read Replication / R2 / Workflows / Containers, `terraform/bootstrap`, Stock Terraform `>1.17`

---

## 1. Frontend Real-Time Sync Architecture

### 1.1 Application Runtime & Build Topology

The `tfclone` Web UI and control plane deploy as a **single Cloudflare Worker** using **TanStack Start** (`@tanstack/react-start`), **TanStack Router**, and **`@cloudflare/vite-plugin`** (`viteEnvironment: { name: "ssr" }`), configured in `cloudflare.config.ts` with `compatibilityFlags: ["nodejs_compat"]` and:

```typescript
assets: {
  notFoundHandling: "single-page-application",
  runWorkerFirst: ["/api/*", "/oauth/*", "/.well-known/*", "/webhooks/*", "/ws/*"],
}
```

> **Access Verification Rule:** Because `assets` is enabled, `ctx.access` is `undefined`. Every SSR route loader, `createServerFn`, `/api/internal/*`, and `/ws/*` upgrade verifies `Cf-Access-Jwt-Assertion` cryptographically via `packages/auth` (see `05-auth-rbac-and-oidc.md` §3.2).

### 1.2 Architectural Split: Relational Control-Plane State vs. Streaming Logs

```mermaid
flowchart TB
    subgraph Browser["Browser (TanStack Start + React)"]
        Palette["Global ⌘K Palette &<br/>Linear-Style Views"]
        TSDB["TanStack DB (@tanstack/react-db)<br/>d2ts Incremental Live Queries<br/>Collections: projects, workspaces, runs,<br/>driftStatus, variableSets, teams"]
        BM["BookmarkStore<br/>(X-TFClone-D1-Bookmark)"]
        LogViewer["Virtualized Log Console<br/>(@tanstack/react-virtual)<br/>ANSI + JSON Plan Diff"]
        Palette --> TSDB
        TSDB <--> BM
    end

    subgraph Edge["Control-Plane Worker"]
        Auth["Cf-Access-Jwt-Assertion +<br/>packages/rbac + D1 withSession(bookmark)"]
        SyncAPI["/api/internal/sync/*<br/>RBAC-Filtered Snapshots & Mutations"]
        LogProxy["/api/internal/runs/:id/logs/:phase<br/>R2 HTTP Range Proxy"]
    end

    subgraph Actors["Noun Durable Objects & Storage"]
        OrgHub["OrgHubDO<br/>1 Multiplexed Hibernated WS / Tab<br/>RBAC-Filtered Deltas & Tombstones"]
        RunDO["RunDO (per runId)<br/>terraform -json NDJSON + Live Log WS<br/>(?afterSeq=N, STX/ETX Framing)"]
        Runner["RunnerDO (Container)<br/>Stock terraform backend 'http'<br/>(Zero R2 Keys Inside Container)"]
        NounDOs["ProjectDO · WorkspaceDO ·<br/>VariableSetDO · RepoDO"]
        D1[("D1 (Read Replication)<br/>withSession(bookmark)")]
        R2[("R2 Bucket<br/>Archived Logs (.log + .idx)<br/>Raw .tfstate (Native SSE-C)")]
    end

    TSDB <-->|"HTTP + X-TFClone-D1-Bookmark"| Auth
    TSDB <-->|"1 Multiplexed WS<br/>/ws/org?sinceSeq=N&bookmark=..."| Auth
    LogViewer <-->|"Hot Path: Live Log WS<br/>/ws/runs/:id/logs?afterSeq=N"| Auth
    LogViewer -->|"Cold Path: HTTP Range (128 KiB)"| Auth

    Auth --> SyncAPI --> D1
    Auth --> OrgHub
    Auth --> RunDO
    Auth --> LogProxy --> R2
    Runner -->|"backend 'http' (LOCK/UNLOCK/GET/POST)<br/>Mid-Apply State Checkpoints"| NounDOs
    Runner -->|"terraform -json NDJSON<br/>Per-Resource Progress & Logs"| RunDO
    NounDOs -->|"R2 Native SSE-C (ssecKey)"| R2
    NounDOs -->|"DO-RPC: publishDelta()<br/>(Locks, Checkpoints, Run Status)"| OrgHub
    RunDO -->|"On Complete: Flush .log + .idx"| R2
```

### 1.3 TanStack DB Collections (`@tanstack/react-db`)

Six core reactive collections hydrate into TanStack DB's Differential Dataflow (`d2ts`) engine, giving sub-millisecond cross-collection joins (`workspaces` ⋈ `projects` ⋈ `runs` ⋈ `driftStatus`) and instant `⌘K` Command Palette filtering across thousands of workspaces:

| Collection | `syncMode` | Primary Key | Source of Truth & Snapshot Source | Sensitive Data Guardrail |
| :--- | :--- | :--- | :--- | :--- |
| **`projects`** | `eager` | `project.id` (`prj-*`) | `ProjectDO` (projected into D1 `projects_index`) | RBAC-filtered server-side; zero unauthorized projects sent. |
| **`workspaces`** | `eager` | `workspace.id` (`ws-*`) | `WorkspaceDO` (projected into D1 `workspaces_index`) | Includes lock status, tags, `currentRunId`, `terraformVersion`, `managedByIac`; zero state/secret data. |
| **`runs`** | `progressive` (recent 50 active/recent org-wide + active workspace's 50 runs; deep history via `@tanstack/query-db-collection` `on-demand`) | `run.id` (`run-*`) | `RunDO` + `WorkspaceDO` run summaries | Status, trigger source, PR metadata, `+add/~change/-destroy` counts, `logFinalized`, `logBytes`; **raw log text is NEVER stored in TanStack DB**. |
| **`driftStatus`** | `eager` | `workspaceId` | `WorkspaceDO` drift state & Workflow schedule metadata | `status` (`healthy` \| `drifted` \| `errored` \| `unknown`), `driftedCount`, `consecutiveFailures`, `schedulePaused`, `cronExpression`, `lastCheckedAt`. |
| **`variableSets`** | `eager` | `varset.id` (`varset-*`) | `VariableSetDO` | Scope (`global` \| `projects` \| `workspaces`), attached IDs, variable count, and **metadata only** (`key`, `category`, `hcl`, `sensitive`); sensitive values are strictly `null`. |
| **`teams`** | `eager` | `team.id` (`team-*`) | D1 `teams` + `team_idp_group_mappings` | Visibility-filtered (`secret` teams hidden from non-members unless org admin/owner). |

**Cold / Paginated Query Collections (`@tanstack/query-db-collection`, `syncMode: "on-demand"`):**
- `stateVersions` (per-workspace immutable state timeline + `sseKeyId` + digest)
- `stateDiff` (on-demand server-computed redacted JSON diff between two serials)
- `effectiveVariables` (merged precedence table for active workspace)
- `webhookDeliveries` (per-repo simplified GitHub delivery log from `RepoDO`: `timestamp`, `repo/event`, `matchedWorkspace`, `triggeredRun`, `status`, `latencyMs` — omitting signature digests, delivery IDs, and changed-file lists)
- `auditEvents` (R2 date-range streaming query from `GET /api/internal/audit`)

### 1.4 Single Multiplexed Hibernated WebSocket (`OrgHubDO`) & D1 Bookmark Propagation

#### Preventing Stale D1 Read Replicas Across HTTP & WebSockets

When a user creates a workspace, updates RBAC, or revokes a token, the write commits on D1 primary and returns a causal bookmark (`X-TFClone-D1-Bookmark: <bm>`). Without bookmark propagation, an immediate TanStack DB snapshot fetch or WebSocket reconnect to `OrgHubDO` could hit a lagging D1 read replica and display stale state or stale RBAC scopes.

```mermaid
sequenceDiagram
    participant UI as Browser (TanStack DB + BookmarkStore)
    participant Worker as Control-Plane Worker
    participant D1P as D1 Primary / Replica
    participant Hub as OrgHubDO (Hibernated WS)

    UI->>Worker: POST /api/internal/workspaces (Create)
    Worker->>D1P: env.DB.withSession("first-primary") -> INSERT
    D1P-->>Worker: session.getBookmark() = "bm-48291"
    Worker-->>UI: 201 Created + X-TFClone-D1-Bookmark: bm-48291 + Set-Cookie

    UI->>UI: BookmarkStore.advance("bm-48291")
    UI->>Worker: GET /api/internal/sync/workspaces<br/>Header: X-TFClone-D1-Bookmark: bm-48291
    Worker->>D1P: env.DB.withSession("bm-48291") -> SELECT (guaranteed >= bm-48291)
    Worker-->>UI: { rows, hubSeq: 9104, bookmark: "bm-48291" }

    UI->>Worker: WS Upgrade /ws/org?sinceSeq=9104&bookmark=bm-48291<br/>(Cookie: tfclone_d1_bookmark=bm-48291)
    Worker->>D1P: env.DB.withSession("bm-48291") -> Resolve user & teamIds
    Worker->>Hub: Forward upgrade w/ X-Auth-User-Id, X-D1-Bookmark: bm-48291
    Hub->>Hub: ctx.acceptWebSocket(server, ["user:" + userId])<br/>Replay delta_ring_buffer WHERE seq > 9104 (RBAC-filtered)
    Hub-->>UI: WELCOME { hubSeq, bookmark } + missed DELTAs
```

#### Multiplexed Wire Protocol (`OrgHubDO` ↔ `OrgSyncSocket`)

- **Connection Scaling & Hibernation:** One WebSocket per browser tab (up to **32,768 concurrent sockets** in `OrgHubDO`, zero idle duration billing via `ctx.acceptWebSocket`). Tag each socket strictly with `["user:" + userId]` (staying far below the 10-tag cap) and keep `ws.serializeAttachment()` under 1 KiB (`{ userId, orgRole, teamIdsHash, subscribedWorkspaceId, d1Bookmark }`, well below the 16 KiB limit).
- **Server → Client Frames:**
  - `WELCOME`: `{ type: "WELCOME", hubSeq: number, d1Bookmark: string }`
  - `DELTA`: `{ type: "DELTA", seq: number, collection: "projects"|"workspaces"|"runs"|"driftStatus"|"variableSets"|"teams", op: "insert"|"update"|"delete", key: string, row?: unknown }`
  - `TOMBSTONE`: `{ type: "TOMBSTONE", seq: number, items: Array<{ collection: string, key: string }>, reason: "rbac_revoked" | "deleted" }`
  - `RESYNC_REQUIRED`: `{ type: "RESYNC_REQUIRED", collections: string[], d1Bookmark: string }` (emitted if `?sinceSeq=` fell out of `OrgHubDO`'s 10,000-entry SQLite ring buffer OR after a privilege elevation granting access to previously hidden projects/workspaces).
  - `BOOKMARK_UPDATE`: `{ type: "BOOKMARK_UPDATE", d1Bookmark: string }` (advances client `BookmarkStore` when server-side RBAC/D1 mutations happen).
- **Client → Server Frames:**
  - `SUBSCRIBE_WORKSPACE`: `{ type: "SUBSCRIBE_WORKSPACE", workspaceId: string | null }` (scopes high-frequency detail updates such as workspace variable metadata to active viewers).
  - `PING` / `PONG` (handled via Cloudflare's `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` **without waking the DO from hibernation**!).
- **Client Reconnection:** Uses `PartySocket` (or custom jittered exponential backoff `500ms → 15s`) passing `?sinceSeq=${lastSeq}&bookmark=${bookmarkStore.current()}` so laptop sleep or edge restarts resume gaplessly.

#### Optimistic Mutations vs. Server-Authoritative Gates

| Action Category | Client Behavior | Rollback / Authority |
| :--- | :--- | :--- |
| **Low-risk metadata edits** (workspace description, tags, `auto_apply`, non-sensitive variable metadata, variable set attachment) | **Optimistic** via TanStack DB `collection.update()` (`$hasPendingWrites` subtle indicator). | `onUpdate` calls Noun DO (`WorkspaceDO` / `VariableSetDO`); throwing on `403` / `409` / `422` automatically rolls back local `d2ts` state. |
| **Critical serialized operations** (Confirm & Apply, Discard, Cancel, Force Cancel, Lock, Force Unlock, State Rollback, Delete Workspace, Token Revocation) | **Server-authoritative** (explicit confirmation modal + pending spinner; **never** optimistically marked applied/unlocked). | Authoritative commit in `WorkspaceDO` / `RunDO` / `TerraformRunWorkflow` / D1 `first-primary`, then delta broadcast via `OrgHubDO` updates all tabs in <100 ms. |

### 1.5 Virtualized Streaming Log Console (`@tanstack/react-virtual` + `RunDO` / R2) & Real-Time `backend "http"` Checkpoints

Raw Terraform plan/apply logs (up to 50+ MB and 50,000+ lines) **bypass TanStack DB entirely** and flow through a dedicated hook `useRunLogStream(runId, phase)`, while live state checkpoints and lock transitions flow directly from `WorkspaceDO` → `OrgHubDO` → TanStack DB:

1. **Container Execution Split (`backend "http"` + `terraform -json` NDJSON):**
   - `RunnerDO` executes stock `terraform` (`>1.17`) with an auto-injected `backend "http"` override targeting `WorkspaceDO` (`GET`/`POST`/`LOCK`/`UNLOCK`) authenticated solely by the phase-scoped `tfc_exec_` token — **zero R2 credentials or SSE-C keys ever enter the container**.
   - Every mid-apply state checkpoint (`POST` from Terraform's HTTP backend) and lock transition commits atomically through `WorkspaceDO` → R2 (using native R2 SSE-C `ssecKey` from Cloudflare Secrets Store) and immediately publishes a delta via `OrgHubDO` → TanStack DB (updating workspace lock badges, serial counters, and live checkpoint indicators across all open tabs in <100 ms).
   - Simultaneously, `RunnerDO` runs `terraform plan -json` / `terraform apply -json` and streams structured **NDJSON events** (`planned_change`, `change_summary`, `apply_start`, `apply_progress`, `apply_complete`, `diagnostic`, `outputs`) plus formatted ANSI output directly into `RunDO`.
2. **Hot Path (Run Active — `RunDO` WebSocket):**
   - Connects to `GET /ws/runs/:runId/logs?phase=plan|apply&afterSeq=<lastSeq>&bookmark=<bm>`.
   - Worker verifies `Cf-Access-Jwt-Assertion` and `packages/rbac` `read_runs` permission on the run's workspace before upgrading to `RunDO.getByName(runId)`.
   - `RunDO` replays SQLite `log_chunks WHERE phase = ? AND seq > afterSeq` in order, then streams live chunks (`{ seq, byteOffset, lineStart, text, jsonEvents?, eof: boolean }`) batched every 100–250 ms from `RunnerDO`, driving live per-resource progress rows (`Creating aws_vpc.main... [12s elapsed]`) in Wireframe #03 without bloating TanStack DB.
   - `RunDO` concurrently supports Terraform CLI's `log-read-url` HTTP byte-range polling with mandatory **STX (`0x02`)** start and **ETX (`0x03`)** EOF framing.
   - If the user's permission is revoked mid-stream, `OrgHubDO` invokes `RunDO.disconnectUser(userId)` closing the socket with WebSocket code `4003`.
3. **Cold Path (Run Completed — R2 HTTP Range Fetches):**
   - On EOF, `RunDO` writes immutable `logs/<wsId>/<runId>/<phase>.log` (UTF-8 ANSI) + `logs/<wsId>/<runId>/<phase>.idx` (compact uint32 byte-offset index every 64 lines) + `plans/<runId>.json` (SSE-C encrypted structured JSON plan summary) to R2, sets `logFinalized = true` in `RunDO`/`WorkspaceDO` (pushing a `runs` delta via `OrgHubDO`), and clears its ephemeral SQLite log chunks.
   - Historical viewers fetch 128 KiB byte windows via `GET /api/internal/runs/:runId/logs/:phase?offset=<n>&length=131072`, which streams directly from `env.ARTIFACTS_BUCKET.get(key, { range: { offset, length } })` after RBAC verification.
4. **Browser Rendering (`@tanstack/react-virtual`):**
   - Maintains an LRU window of decoded line chunks (max 10,000 lines resident in RAM at once) paired with `@tanstack/react-virtual` (`useVirtualizer`) using monospace fixed-line height estimates + dynamic wrap measurement.
   - Supports ANSI 256-color rendering, live sticky follow-tail toggle, regex/substring search (client-side for hot/small logs; Worker streaming range scan for >10 MB archived logs), jump-to-first-error, and instant toggle between **Raw Console** and **Structured Resource Progress / Diff (`+add / ~change / -destroy / ±replace`)**.

### 1.6 UI Copy Hygiene & Organization Navigation Boundaries

1. **Strict UI Copy Hygiene Rule:** User-facing UI copy — including navigation items, headings, badges, status pills, empty states, tooltips, and error messages — MUST **NEVER** leak internal implementation details (`TanStack`, `OrgHubDO`, `WorkspaceDO`, `RunDO`, `RepoDO`, `D1`, `R2`, `workerd`, `KEK`, `SSE-C`, `Tier 1/2/3`, etc.). All UI copy speaks exclusively in clean user/domain terminology (`Workspaces`, `Projects`, `Permissions`, `Live`, `Synced`, `Encrypted`).
2. **Simplified Organization Sidebar:** The left sidebar's Organization section contains strictly six focused items:
   - **`General`** — org metadata + simple `Local Bootstrap` vs `Cutover` status
   - **`Projects & Permissions`** — labeled `Permissions` (no Tier 1/2/3 jargon)
   - **`OIDC`** — Issuer/JWKS URLs and provider configurations only (no mint-rate, custody, or rotation metrics; KEK rotation deferred to v1.1)
   - **`API Tokens`** — User, Team, and Organization API tokens
   - **`Audit Log`** — filterable R2-backed audit stream
   - **`GitHub`** — connected repositories + simplified webhook delivery log (`timestamp`, `repo/event`, `matched workspace`, `triggered run`, `status`, `latency`)
3. **Standalone & CLI-Only Boundaries:** **CLI Login** (`/oauth/authorize`) is a standalone consent screen (never shown in the sidebar). **Break-Glass R2 recovery** is strictly an operator CLI/runbook procedure and is **never** surfaced in the Web UI.

---

## 2. Complete Mapping of All 10 Wireframes (`01`..`10`)

Every screen in `docs/product/wireframes/` maps deterministically to TanStack Router routes, TanStack DB live queries, Noun DO RPCs, and D1 Bookmark session modes:

| # | Wireframe File | TanStack Router Route | D1 Session Mode & Bookmark | TanStack DB Live Queries / Cold Queries | Noun DO RPCs & Live Sockets | Key UI Actions & Required RBAC Gate |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| **01** | `01-overview-workspaces.html` | `/` & `/workspaces` (`?project=&status=&drift=&q=`) | SSR: client bookmark or `first-unconstrained`; Create modal: `first-primary` | `useLiveQuery`: `workspaces` ⋈ `projects` ⋈ `driftStatus` ⋈ latest `runs` (filtered by project/status/drift/tags) | `OrgHubDO` WS (`projects`, `workspaces`, `runs`, `driftStatus`); Create Workspace → `ProjectDO` + `WorkspaceDO.create()` | Filter/search (`⌘K`), **Create Workspace** (`create_workspaces` on target Project; both UI/API and Terraform IaC creation supported, with `"IaC-Managed"` badge when Terraform-owned) |
| **02** | `02-workspace-overview.html` | `/projects/$project/workspaces/$workspace` | SSR: client bookmark; Lock/Run/Settings mutations: `first-primary` | `useLiveQuery`: single `workspaces` row + `runs` queue + `driftStatus`; Cold: `stateOutputs` (`WorkspaceDO`), `runTriggersDAG` | `OrgHubDO` (`SUBSCRIBE_WORKSPACE`), `WorkspaceDO.{getDetail, lock, unlock, forceUnlock, queueRun, updateSettings, addRunTrigger}` | **Start Plan & Apply / Speculative Plan** (`plan`/`apply`), **Lock/Unlock** (`lock_unlock`), **Force Unlock** (`force_unlock`), **Edit Runtime/VCS/Auto-Apply** (`manage_workspace_settings`), **Run Triggers DAG** (`manage_run_triggers`) |
| **03** | `03-run-detail-streaming.html` | `/runs/$runId` (`?tab=console\|diff`) | SSR: client bookmark; Confirm/Discard/Force-Cancel: `first-primary` | `useLiveQuery`: `runs` row + `workspaces` row; Cold: structured JSON plan diff (`R2`) | `OrgHubDO` (run state machine transitions) + **`RunDO` WS** (`/ws/runs/:runId/logs?afterSeq=`) / R2 Range Proxy; `TerraformRunWorkflow.sendEvent("run_approval")`; `RunnerDO.cancelAndDestroy()` | **Confirm & Apply** (`apply`), **Discard** (`apply`), **Cancel** (`plan`/`apply`), **Force Cancel** (`force_unlock` or `admin`), Search/Jump-to-Error (`read_runs`) |
| **04** | `04-state-versions-recovery.html` | `/workspaces/$workspace/state` (`?compareA=&compareB=`) | SSR: client bookmark; Rollback/Reconcile: `first-primary` | `useLiveQuery`: `workspaces` row (lock state + live mid-apply checkpoint serial); Cold: `stateVersions` list, `refusedStates`, server-redacted `stateDiff` | `WorkspaceDO.{listStateVersions, getRedactedDiff, rollbackToSerial, listStagedRefusedStates, discardStagedState}` + R2 native SSE-C (`ssecKey`) read | **Browse Immutable State Timeline** (`read_state_versions`), **Inspect Redacted Diff** (`read_state_versions`), **Non-Destructive Rollback** (`manage_state_rollback`), **Reconcile Staged State** *(Break-Glass R2 recovery is strictly CLI/runbook-only — never in UI)* |
| **05** | `05-variables-and-sets.html` | `/workspaces/$workspace/variables` & `/variable-sets` | SSR: client bookmark; Var/Set writes: `first-primary` | `useLiveQuery`: `variableSets` + `projects` + `workspaces`; Cold: `effectiveVariables` (precedence inspector) | `OrgHubDO` (`SUBSCRIBE_WORKSPACE`), `WorkspaceDO.{listVars, upsertVar, deleteVar, getEffectiveVars}`, `VariableSetDO.{create, update, upsertVar, attachProjects, attachWorkspaces}` | **Add/Edit Variable & Replace Sensitive Value** (`manage_variables` — write-only), **Inspect Precedence** (`read_variables`), **Create/Attach Variable Sets** (`admin` or project `maintain`) |
| **06** | `06-drift-and-schedules.html` | `/drift` (`?project=&onlyDrifted=`) | SSR: client bookmark; Schedule edit / Trigger: `first-primary` | `useLiveQuery`: `driftStatus` ⋈ `workspaces` ⋈ `projects` (grouped by health, auto-paused banners) | `OrgHubDO` (`driftStatus` deltas), `WorkspaceDO.{updateSchedule, resumeSchedule, triggerDriftCheck, queueRemediationRun}` → `DriftDetectionWorkflow` | **Inspect Drift Plan** (`read_runs`), **Queue Remediation Run** (`plan`/`apply`), **Edit/Resume Workflow Schedule** (`manage_schedules`) |
| **07** | `07-rbac-teams-projects.html` | `/settings/permissions` (`?tab=permissions\|teams\|simulator`) | All mutations: `first-primary`; Matrix reads: client bookmark | `useLiveQuery`: `teams`, `projects`, `workspaces`; Cold: `users`, `projectGrants`, `workspaceGrants`, simulator trace | `ProjectDO.{listGrants, upsertGrant, deleteGrant}`, `WorkspaceDO.{listGrants, upsertGrant, deleteGrant}`, `OrgHubDO.notifyPermissionChanged()` | **Map Access Groups → Teams** (Org `admin`/`owner`), **Edit `Permissions`** (presented cleanly without Tier 1/2/3 jargon; `manage_project_access` / `manage_workspace_access`), **Effective Permission Simulator** (`POST /api/internal/rbac/simulate`) |
| **08** | `08-oidc-security-keys.html` | `/settings/oidc`, `/settings/tokens`, `/settings/audit` | Token/OIDC writes: `first-primary`; Audit view: R2 range scan | `useLiveQuery`: `teams`, `projects`, `workspaces` (for OIDC scope pickers); Cold: `oidcProviders`, `apiTokens`, `auditEvents` (R2) | D1 `first-primary` (tokens, OIDC configs), `AuditSinkDO` flush + R2 `GET /api/internal/audit` *(KEK rotation Workflow & UI deferred to v1.1)* | **OIDC:** Issuer/JWKS URLs + Add/Edit AWS/GCP/Anthropic/OpenAI/Custom Provider Configs only (`admin`/`owner`; no mint-rate/custody/rotation metrics); **API Tokens:** Create/Revoke User/Team/Org Tokens (self or `owner`); **Audit Log:** Filter & export (`admin`/`owner`) |
| **09** | `09-github-vcs-and-bootstrap.html` | `/settings/general` & `/settings/github` | Mutations: `first-primary`; Status reads: client bookmark | `useLiveQuery`: `workspaces` (incl. `platform-bootstrap` cutover state); Cold: `githubRepos`, simplified `webhookDeliveries` | `RepoDO.{listBindings, connectRepo, rotateWebhookSecret, listDeliveries}`, `WorkspaceDO.getBootstrapStatus()` | **General:** View simple `Local Bootstrap` vs `Cutover` status *(no Break-Glass UI)*; **GitHub:** Connect Repository (`manage_vcs_settings` / `admin`), Inspect simplified webhook delivery log (`timestamp`, `repo/event`, `matched workspace`, `triggered run`, `status`, `latency`) |
| **10** | `10-cli-login-device-auth.html` | `/oauth/authorize` *(Standalone — not in sidebar)* | `GET`: `first-unconstrained` (Access JWT verified); `POST`: `first-primary` | None (standalone minimal SSR consent page; zero TanStack DB boot required for sub-50ms CLI login!) | D1 `first-primary` (`INSERT oauth_authorization_codes`, 60s TTL) → `AuditSinkDO` (`auth.cli_login`) | **Approve / Deny `terraform login` PKCE Consent** (any active Cloudflare Access authenticated user) |

---

## 3. Self-Hosting `terraform/bootstrap` Module, Cutover & Break-Glass Recovery

### 3.1 Repository Layout

```text
tfclone/
├── terraform/
│   └── bootstrap/
│       ├── versions.tf          # Terraform >1.17, cloudflare & hashicorp/tfe providers
│       ├── backend.tf           # Phase 1: local {} -> Phase 2: cloud { hostname = ... }
│       ├── cloudflare_core.tf   # R2 bucket + lifecycle rules, D1 (read replication), Secrets Store (KEK_V1 + STATE_SSE_KEY_V1)
│       ├── cloudflare_access.tf # Reusable Access policies, Allow app (/*, /oauth/authorize), Bypass apps
│       ├── control_plane.tf     # cf deploy invocation + Worker domains + Containers + Noun DO bindings
│       ├── tfe_org.tf           # hashicorp/tfe: platform-bootstrap project/workspace, teams, RBAC, OIDC, VCS
│       ├── variables.tf
│       └── outputs.tf
├── tools/
│   ├── bootstrap-cli/           # `pnpm bootstrap init | cutover | verify`
│   └── recovery-cli/            # `pnpm recovery list-states | pull-state | push-repaired-state`
```

### 3.2 Phase 1 — Local Day-0 Bootstrap (`cf` CLI Token + Local State)

Phase 1 runs from an operator's workstation using a local **`cf` CLI** session (`cf auth login` / `CLOUDFLARE_API_TOKEN`) and **local Terraform state** (`terraform/bootstrap/terraform.tfstate`):

1. **Preflight & Key Generation (`pnpm bootstrap init`):**
   - Verifies `cf auth whoami`, `terraform version` (`>1.17`), and Docker (`linux/amd64` buildx capability for Terraform runner images).
   - Generates a cryptographically random 32-byte **Hybrid Post-Quantum `X-Wing` (`ML-KEM-768 + X25519`) master decapsulation seed** (`PQ_KEK_PRIV_V1` / `tfclone-pq-kek-priv-v1`, 44 chars base64; Secrets Store allows up to 65,536 bytes per secret and 100 secrets per account) and derives its 1,216-byte public encapsulation key (`pk_mlkem768 || pk_x25519`) seeded into D1 `pq_kek_keyring`:
     - **Unified Hybrid PQ Key Wrapping:** Every R2 `.tfstate`/plan/audit object gets a fresh random 256-bit R2 native **SSE-C (`ssecKey`)** wrapped under `PQ_KEK_PUB_V1` (zero custom R2 binary framing), and every sensitive DO/D1 secret (workspace/varset variables, OIDC RS256 private key, webhook secrets) gets a fresh 256-bit DEK wrapped under the exact same `X-Wing` (`ML-KEM-768 + X25519` -> `AES-256-GCM`) envelope.
     - **Post-1.0 (v1.1) Rotation Readiness:** v1.0 operates with the single active `PQ_KEK_PRIV_V1` slot while retaining the `pq_kek_id` column across all schemas, so automated `KeyRotationWorkflow` (`PQ_KEK_V1 -> PQ_KEK_V2`, re-encapsulating only 32-byte keys with zero R2 re-copying) plugs into v1.1 with zero database schema migrations.
   - Prompts the operator to store an **offline break-glass copy** of the 32-byte `PQ_KEK_PRIV_V1` X-Wing seed in the org's hardware/enterprise vault (e.g., 1Password / KMS offline escrow) before writing anything to Cloudflare. For break-glass recovery, `tools/recovery-cli` (using `@noble/post-quantum/hybrid.js` `xwing`) decapsulates the `platform-bootstrap` state's `.pqkey.json` sidecar offline to recover its 32-byte R2 `ssecKey`, then pulls raw `.tfstate` JSON straight from R2 via standard `aws s3api --sse-customer-key` or stock `terraform` `backend "s3"`.
   - Generates a short-lived Day-0 `tfc_boot_` bootstrap token (2-hour TTL) passed via ephemeral env var during Phase 1.
2. **Provisioned Cloudflare Infrastructure (`terraform apply`):**
   - **R2 Bucket (`tfclone-artifacts`) with Explicit Lifecycle Rules:**
     - `states/`: **No expiration** (`prevent_destroy = true`), immutable write-once raw `.tfstate` JSON objects encrypted natively by R2 SSE-C (`ssecKey = STATE_SSE_KEY_V*`).
     - `audit/`: Retain **365 days** (or compliance policy), immutable write-once `.jsonl.gz` + manifests.
     - `logs/`: Expire after **90 days** (configurable) to bound storage costs.
     - `configs/` and `plans/`: Expire after **30 days** (superseded run tarballs and SSE-C encrypted binary plans).
   - **Cloudflare Secrets Store (`PQ_KEK_PRIV_V1`):** Creates/binds the single active `tfclone-pq-kek-priv-v1` X-Wing master seed slot with Worker binding permission (`pq_kek_id` retained in all schemas for zero-migration v1.1 rotation).
   - **Cloudflare D1 (`tfclone-db`) with Global Read Replication Enabled:** Applies `0001_identity_rbac_oidc.sql` migrations and seeds the initial organization row + `tfc_boot_` SHA-256 hash.
   - **Cloudflare Access Reusable Policies & Path-Scoped Applications:**
     - Reusable Allow policy (`/access/policies`) matching org IdP + MFA.
     - Main Access App (`tf.<domain>`, `/*` and `/oauth/authorize` → Allow).
     - Path-scoped Bypass Apps (`/.well-known/*`, `/oauth/token`, `/api/v2/*`, `/webhooks/github` → Bypass).
   - **Control-Plane Worker, Noun DOs, Workflows & Container:**
     - Deploys via `cf deploy --mode production --durable-objects-code-update-mode deferred --containers-rollout gradual` registering `ProjectDO`, `WorkspaceDO`, `RepoDO`, `RunDO`, `VariableSetDO`, `RunnerDO` (using the single lean `tf-runner` `linux/amd64` container image that resolves and SHA-256/signature verifies each workspace's pinned Terraform `>1.17` binary on startup), `OrgHubDO`, `AuditSinkDO`, `TerraformRunWorkflow`, `DriftDetectionWorkflow`, and `OrphanSweepWorkflow` (`KeyRotationWorkflow` deferred to v1.1).
   - **Initial Control-Plane Configuration (`hashicorp/tfe` provider using `tfc_boot_`):**
     - Creates `platform-bootstrap` Project & `platform-bootstrap` Workspace (`execution_mode = "remote"`, `auto_apply = false`, VCS bound to the org's `bootstrap` GitHub repository, `managed_by_iac = true`).
     - Creates core Teams (`platform-admins`, `engineering`), Access Group → Team mappings, Project/Workspace RBAC grants, OIDC provider templates (AWS/GCP/Anthropic/OpenAI), and initial workload workspaces.
3. **Phase 1 Smoke Verification (`pnpm bootstrap verify`):**
   - Verifies `GET /.well-known/terraform.json`, `GET /api/v2/ping` (`TFP-API-Version`), `GET /.well-known/openid-configuration`, `GET /.well-known/jwks.json`, and confirms `/api/v2/account/details` returns `401` without a token and `200` with `tfc_boot_`.

### 3.3 Phase 2 — Backend Cutover to Self-Hosting (`cloud {}` + State Migration)

1. **Authenticate CLI via Cloudflare Access SSO:**
   ```bash
   terraform login tf.acme.internal
   # Opens browser -> Cloudflare Access SSO -> Wireframe #10 -> stores tfc_u_ token
   ```
2. **Flip `terraform/bootstrap/backend.tf` from local state to `cloud {}`:**
   ```hcl
   terraform {
     cloud {
       hostname     = "tf.acme.internal"
       organization = "acme-infra"
       workspaces {
         project = "platform-bootstrap"
         name    = "platform-bootstrap"
       }
     }
   }
   ```
3. **Migrate State & Verify Zero-Diff:**
   ```bash
   terraform init -migrate-state
   terraform plan   # MUST report: "No changes. Your infrastructure matches the configuration."
   ```
4. **Revoke Bootstrap Token & Lock Into GitOps:**
   - Run `pnpm bootstrap cutover --revoke-boot-token` (revokes `tfc_boot_` via D1 `first-primary`, emits `bootstrap.cutover_completed` to `AuditSinkDO`, and deletes local `terraform.tfstate` + backups).
   - Commit `backend.tf` in a PR to the `bootstrap` repo: GitHub webhook fires → `RepoDO` triggers a speculative plan → Commit Status turns green → merge to `main`.
5. **Self-Destruction Safeguards:**
   - `lifecycle { prevent_destroy = true }` on R2 bucket, D1 database, Secrets Store KEKs, and Cloudflare Access App.
   - `platform-bootstrap` workspace enforces `auto_apply = false` and requires org `owner` approval.
   - Worker deployments from `platform-bootstrap` always pass `--durable-objects-code-update-mode=deferred --durable-objects-code-update-max-delay=3600` so an in-flight self-hosting apply never kills its own `RunnerDO` or `WorkspaceDO`.

### 3.4 Phase 3 — Break-Glass R2 SSE-C State Recovery & Local Repair Playbook (Operator CLI / Runbook Only)

> **UI Boundary:** Break-Glass R2 recovery is strictly an **operator CLI and runbook procedure** — it is never surfaced in the Web UI.

Because `tfclone` stores **raw Terraform `.tfstate` JSON encrypted natively by Cloudflare R2 via per-object SSE-C (`ssecKey` wrapped under `PQ_KEK_PRIV_V1`)** with **zero custom binary chunk formats**, break-glass recovery requires **zero dependency on the control-plane Worker, D1, or Cloudflare Access.**

An operator with break-glass Cloudflare R2 S3 credentials and the escrowed `STATE_SSE_KEY_V*` has two equally simple, standard recovery paths:

#### Option A: Pull Raw `.tfstate` Directly via Standard `aws s3api` SSE-C (or `tools/recovery-cli` wrapper)

Every state version object in R2 lives at `states/<workspaceId>/<serial>-<svId>.tfstate` (raw JSON encrypted natively by R2 SSE-C; `customMetadata` records `sseKeyId`, `serial`, `lineage`, and `sha256`):

1. **Locate Latest State Key:**
   ```bash
   aws s3api list-objects-v2 \
     --endpoint-url "https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com" \
     --bucket tfclone-artifacts \
     --prefix "states/ws-01JBOOT/"
   # (Or convenience wrapper: pnpm recovery list-states --workspace-id ws-01JBOOT)
   ```
2. **Download Plaintext `.tfstate` Directly from R2 Using Native SSE-C:**
   ```bash
   # STATE_SSE_KEY_B64 = 44-char base64 of the 32-byte key from break-glass vault / Secrets Store
   KEY_MD5=$(printf '%s' "$STATE_SSE_KEY_B64" | base64 -d | openssl dgst -md5 -binary | base64)

   aws s3api get-object \
     --endpoint-url "https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com" \
     --bucket tfclone-artifacts \
     --key "states/ws-01JBOOT/000042-sv-01J....tfstate" \
     --sse-customer-algorithm AES256 \
     --sse-customer-key "$STATE_SSE_KEY_B64" \
     --sse-customer-key-md5 "$KEY_MD5" \
     ./recovery-terraform.tfstate
   chmod 0600 ./recovery-terraform.tfstate
   # (Or convenience wrapper: pnpm recovery pull-state --workspace-id ws-01JBOOT --out ./recovery-terraform.tfstate)
   ```
   R2 validates `STATE_SSE_KEY_B64` server-side and streams back standard, unmodified Terraform `.tfstate` JSON directly.

#### Option B: Point Stock Local `terraform` Directly at R2 via `backend "s3"` with `sse_customer_key`

For zero-copy emergency repair without even downloading a local state file first, temporarily point `terraform/bootstrap/backend.tf` directly at the R2 object using stock Terraform's S3 backend SSE-C support:

```hcl
terraform {
  backend "s3" {
    bucket                      = "tfclone-artifacts"
    key                         = "states/ws-01JBOOT/000042-sv-01J....tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://<account_id>.r2.cloudflarestorage.com" }
    sse_customer_key            = var.break_glass_state_sse_key_b64 # or AWS_SSE_CUSTOMER_KEY env
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    use_path_style              = true
  }
}
```

#### Local Emergency Repair & Re-Cutover Playbook

1. Pull `./recovery-terraform.tfstate` via Option A (into `terraform/bootstrap/terraform.tfstate`, switching `backend.tf` temporarily to `local {}`) **or** configure Option B (`backend "s3"` pointing to a fresh repair key).
2. Run `terraform init -reconfigure` and `terraform plan` to confirm only the broken Access policy / Worker deployment is targeted.
3. Run `terraform apply` using local `CLOUDFLARE_API_TOKEN` to restore Cloudflare Access / control-plane availability.
4. Verify `https://tf.acme.internal` is healthy and SSO works again.
5. Re-enable `cloud {}` in `backend.tf`, run `terraform init -migrate-state` (which commits the repaired state as `serial = 43` via `WorkspaceDO` → R2 SSE-C; run `terraform force-unlock` first if a stale lock remained), verify a zero-diff `terraform plan`, rotate break-glass credentials, and securely delete `./recovery-terraform.tfstate`.

---

## 4. 3-Tier Compatibility & Integration Test Strategy

```mermaid
flowchart TB
    T3["Tier 3: Upstream HashiCorp Conformance Gates (CI Nightly & API PRs)<br/>• hashicorp/go-tfe (~70+ integration tests)<br/>• hashicorp/terraform-provider-tfe (TestAccTFE*)<br/>• hashicorp/terraform (internal/cloud/e2e)<br/>• Live Cloudflare Staging Account Release Gate"]
    T2["Tier 2: Real Stock Terraform (>1.17) Black-Box E2E (Every PR, ~3–5 min)<br/>• terraform_data fixtures (zero cloud flakiness)<br/>• Fake GitHub PR/Merge + Live OIDC JWKS Verification<br/>• Self-Hosting Cutover + Interrupted-Run & R2 Recovery E2E"]
    T1["Tier 1: Fast workerd Unit & Actor Contract Suite (Every Commit, <30s)<br/>• @cloudflare/vitest-pool-workers<br/>• All 8 Noun DOs, Crypto/KEK, RBAC, D1 Bookmarks, JSON:API, Miniflare Container Proxy"]

    T1 --> T2 --> T3
```

### 4.1 Tier 1 — Fast `workerd` Unit & Actor Contract Suite (`@cloudflare/vitest-pool-workers`, <30s, Every Commit)

Runs completely offline inside `workerd` via `@cloudflare/vitest-pool-workers` with zero external network dependencies:

| Test Suite | Target Components | Mandatory Assertions |
| :--- | :--- | :--- |
| **Noun DO Actor & `backend "http"` CAS Tests** | `WorkspaceDO`, `ProjectDO`, `RunDO`, `VariableSetDO`, `RepoDO`, `OrgHubDO`, `AuditSinkDO` | • `WorkspaceDO`: stock Terraform **`backend "http"`** (`GET`/`POST`/`LOCK`/`UNLOCK`) authenticated by `tfc_exec_`, mid-apply state checkpoints committed to R2 with `ssecKey`, `409`/`423` lock contention, `transactionSync()` strict monotonic `serial` & `lineage` CAS rejection, FIFO mutating run queue advancement, concurrent speculative plan bypass, refused-state staging on mismatch, non-destructive rollback (`serial + 1`), and real-time checkpoint/lock delta fan-out to `OrgHubDO`.<br>• `ProjectDO`: team grant CRUD & varset attachment.<br>• `RunDO`: **`terraform -json` NDJSON** event ingestion (`planned_change`, `apply_start`, `apply_progress`, `apply_complete`, `diagnostic`), chunk sequencing, `?afterSeq=` replay, STX (`0x02`) / ETX (`0x03`) log-read-url framing, R2 flush & SQLite cleanup.<br>• `VariableSetDO`: deterministic 5-level precedence (`Global < Project < Workspace Set < Workspace Var < CLI -var`).<br>• `RepoDO`: HMAC-SHA256 verification, duplicate delivery rejection, branch & working-directory path filter matching.<br>• `OrgHubDO`: Hibernated WS RBAC filtering, instant revocation `TOMBSTONE` delivery, `?sinceSeq=` catch-up & `RESYNC_REQUIRED` overflow.<br>• `AuditSinkDO`: alarm/size batching, write-once R2 `.jsonl.gz`, ETag CAS daily manifest updates, date-range streaming scan. |
| **Crypto (R2 SSE-C + D1 Envelope), OIDC & Access Tests** | `packages/crypto`, `packages/auth`, `packages/oidc` | • **Hybrid PQ (`X-Wing`) + R2 Native SSE-C (`ssecKey`):** PUT/GET raw `.tfstate` JSON with per-object `ssecKey` wrapped under `PQ_KEK_PUB_V1` (retaining `pq_kek_id` column for zero-migration v1.1 rotation), wrong-key rejection, and AAD mismatch rejection.<br>• **Small-Secret Envelope Encryption (D1/DO):** AES-256-GCM DEK/PQ-KEK round-trip for sensitive variables & OIDC RSA private key, and cross-workspace AAD transplant rejection.<br>• `Cf-Access-Jwt-Assertion` RS256 verification, JWKS caching & unknown-`kid` refresh, `aud`/`iss`/`exp`/`alg=none` negative tests.<br>• `login.v1` PKCE `S256` validation, 60s code expiry, single-use atomic replay rejection, non-loopback `redirect_uri` rejection, `POST /oauth/token` accepting both HTTP Basic Auth and form-body `client_id`.<br>• Self-hosted OIDC issuer JWT minting (`RS256` + explicit `kid`), JWKS verification, provider template env/file compilation (AWS, GCP, Anthropic, OpenAI, Custom), reserved-claim override blocking. |
| **RBAC & D1 Bookmark Consistency Tests** | `packages/rbac`, `packages/db/session` | • Full permission matrix across 3 tiers (OrgRole × ProjectDO × WorkspaceDO) and all 5 token tiers (`tfc_u_`, `tfc_t_`, `tfc_o_`, `tfc_exec_`, `tfc_boot_`).<br>• Strict `401` vs `403` vs `404` status verification.<br>• Mocked D1 session verifier confirming `first-primary` is selected for all mutations/revocations/critical gates, `first-unconstrained` for unbookmarked reads, and `X-TFClone-D1-Bookmark` propagates through HTTP headers, cookies, and `OrgHubDO` WebSocket handshakes. |
| **JSON:API Wire Contract Tests** | `apps/control-plane/api/v2` | • `GET /.well-known/terraform.json` (`tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, `login.v1`).<br>• `GET /api/v2/ping` (`TFP-API-Version`, `TFP-AppName`, `Content-Type: application/vnd.api+json`).<br>• `PATCH` partial-update preservation (omitted fields untouched; explicit `null` clears), kebab-case `meta.pagination`, `include=` sideloading, JSON:API `errors[]` format, and verbatim preservation of Terraform 1.12+ state identity fields. |
| **Miniflare Container Proxy Tests** | `RunnerDO`, `TerraformRunWorkflow` | • Intercepts `getTcpPort(8080).fetch()` in Miniflare with a deterministic fake runner daemon verifying: container receives only `tfc_exec_` + `backend "http"` URL (zero R2 keys/credentials), `terraform -json` NDJSON event streaming into `RunDO`, mid-apply `backend "http"` `POST` checkpoints reaching `WorkspaceDO` → R2 SSE-C → `OrgHubDO`, periodic `renewActivityTimeout()` during slow runs, secret/OIDC log redaction, `NonRetryableError` (zero apply retries), and `force-cancel` 3-step sequence (`cancelAndDestroy()` → `terminate()` → `finalizeRun()`). |

### 4.2 Tier 2 — Real Stock Terraform `>1.17` Black-Box E2E Suite (Every PR, ~3–5 min)

Boots the real `tfclone` Worker locally (`cf dev` / `workerd` with local D1/R2/DO persistence behind an ephemeral local HTTPS proxy trusted via `SSL_CERT_FILE`), a real pinned **stock HashiCorp Terraform `>1.17`** binary (e.g., `1.17.x`), a real `linux/amd64` runner container daemon, an in-process **Fake GitHub Server**, and a **Local OIDC Verifier**:

1. **Zero Cloud Flakiness with `terraform_data`:** All E2E fixtures use Terraform's built-in `terraform_data` resource (plus `output`, `sensitive`, `ephemeral` 1.10+, and `moved`/`import` blocks) so plans/applies execute in <2 seconds with zero AWS/GCP flakiness.
2. **Mandatory Tier 2 Scenarios:**
   - **Scenario A — Automated `terraform login` PKCE:** Launches `terraform login` against local HTTPS hostname, follows browser redirect with dev Access JWT to `/oauth/authorize`, approves consent, verifies loopback handoff to `/oauth/token`, and confirms `~/.terraform.d/credentials.tfrc.json` receives a valid `tfc_u_` token.
   - **Scenario B — `cloud {}` Init, Tags, `backend "http"` & `terraform -json` Remote Execution:** `terraform init` by workspace name, project, and **Terraform 1.16+ uppercase key/value tags**; speculative `terraform plan`; `terraform plan -minimal-refresh` (1.17+), `-out`, `-target`, `-replace`, `-refresh-only`; saved-plan `terraform apply` exercising stock container `backend "http"` (`LOCK`/`GET`/`POST`/`UNLOCK` → `WorkspaceDO` → R2 native SSE-C) and verifying live `terraform -json` per-resource progress events arriving via `RunDO` WS + mid-apply checkpoint deltas via `OrgHubDO` WS; **stale-plan rejection** (modifying state between plan and apply); `terraform output` (including sensitive & ephemeral outputs); `terraform destroy`.
   - **Scenario C — Local Execution & State CLI Operations:** Switches workspace to `execution-mode = "local"`, runs `apply`, then executes `terraform state list`, `pull`, `mv`, `rm`, `push`, and `terraform force-unlock <LOCK_ID>`, verifying `WorkspaceDO` locking and R2 native SSE-C storage at every step.
   - **Scenario D — Fake-GitHub VCS Flow & Run Triggers:**
     - Fake GitHub sends HMAC-signed `pull_request` (`opened` → `synchronize`) webhook to `/webhooks/github` → verifies speculative plan executes, GitHub receives `pending` → `success` Commit Status and PR plan summary comment (`+add / ~change / -destroy`).
     - Fake GitHub sends `push` (`main`) webhook → verifies mutating run queues, pauses at `waitForEvent("run_approval")` when `auto_apply = false`, resumes on API confirmation, commits state, and fires a downstream **Run Trigger** (and verifies a subsequent no-op apply with zero state delta does **not** fire the trigger).
   - **Scenario E — Live OIDC JWT Verification Inside Container Run:**
     - Configures AWS + Custom OIDC templates on a test workspace.
     - During both `plan` and `apply`, the fixture posts `TFC_WORKLOAD_IDENTITY_TOKEN` and `TFC_WORKLOAD_IDENTITY_TOKEN_CUSTOM` to the Local OIDC Verifier, which fetches `/.well-known/openid-configuration` and `/.well-known/jwks.json`, verifies RS256 signature + `kid`, and asserts exact `sub` transitions (`...:run_phase:plan` during plan, `...:run_phase:apply` during apply), `aud`, and all `terraform_*` claims.
   - **Scenario F — Self-Hosting Cutover, Interrupted-Run Mid-Apply Recovery & Native R2 SSE-C Break-Glass Pull:**
     - Applies a miniature `bootstrap` fixture using local state → flips `backend.tf` to `cloud {}` → runs `terraform init -migrate-state` → asserts zero-diff `terraform plan`.
     - Starts a second `terraform apply` with multiple `terraform_data` resources (triggering a mid-apply `backend "http"` state checkpoint into `WorkspaceDO` → R2) and **force-kills the runner mid-apply** → asserts `WorkspaceDO` preserves the workspace lock and retains the last committed mid-apply checkpoint cleanly → runs audited `force-unlock`.
     - With the control-plane Worker **stopped**, pulls raw `.tfstate` directly from the R2 store via standard S3 SSE-C (`--sse-customer-algorithm AES256 --sse-customer-key $STATE_SSE_KEY_V1`, plus testing stock local `terraform` with `backend "s3" { sse_customer_key = ... }`), confirming byte-exact JSON state recovery with zero custom binary decryptors, then cleans up with `terraform destroy`.

### 4.3 Tier 3 — Upstream HashiCorp Conformance CI Gates (API-Touching PRs, Nightly & Release)

Pinned upstream HashiCorp repositories execute unmodified against `tfclone` in CI:

#### Gate 3A: `hashicorp/go-tfe` Integration Suite (~70+ 1.0-Scoped Tests)

```bash
export ENABLE_TFE_INTEGRATION_TESTS=true
export TFE_ADDRESS="https://tf.local.test:8787"
export TFE_TOKEN="$ADMIN_ORG_TOKEN"

go test -v -count=1 -timeout 30m \
  -run '^Test(Organizations|OrganizationMemberships|Projects|Workspaces|Variables|VariableSets|Runs|Plans|Applies|ConfigurationVersions|StateVersions|StateVersionOutputs|RunTriggers|Teams|TeamAccess|TeamMemberships|TeamProjectAccess|OAuthClients|OAuthTokens|Users|OrganizationTokens|TeamTokens|AssessmentResults)' \
  .
```

- **Excluded (Post-1.0):** `RegistryModules`, `NoCodeModules`, `Policies`, `PolicyChecks`, `PolicySets`, `RunTasks`, `CostEstimates`, `AgentPools`, `AgentTokens`, `NotificationConfigurations`, `SSHKeys`, `AuditTrails`.

#### Gate 3B: `hashicorp/terraform-provider-tfe` Acceptance Suite (`TestAccTFE*`)

```bash
export TF_ACC=1
export TFE_HOSTNAME="tf.local.test:8787"
export TFE_TOKEN="$ADMIN_ORG_TOKEN"
export TFE_SSL_SKIP_VERIFY=true

go test -v ./internal/provider/... -count=1 -timeout 60m \
  -run '^TestAccTFE(Organization|Project|Workspace|WorkspaceSettings|Variable|VariableSet|WorkspaceVariableSet|ProjectVariableSet|RunTrigger|Team|TeamAccess|TeamProjectAccess|Outputs|OAuthClient|OrganizationToken|TeamToken)_' \
  -skip '(AgentPool|Sentinel|PolicySet|RunTask|CostEstimate|HYOK|Stacks)'
```

- Additionally runs `terraform plan` / `apply` / `destroy` of `terraform/bootstrap/tfe_org.tf` using the stock `hashicorp/tfe` provider against a fresh local control plane on every PR touching `/api/v2/*` or `terraform/bootstrap/`.

#### Gate 3C: `hashicorp/terraform` `internal/cloud/e2e` Suite

```bash
export TF_ACC=1
export TFE_HOSTNAME="tf.local.test:8787"
export TFE_TOKEN="$ADMIN_ORG_TOKEN"

go test -v ./internal/cloud/e2e/... -count=1 -timeout 30m \
  -run 'Test(MigrateStateSingleToTFC|CloudPlan|CloudApply|CloudDestroy|CloudWorkspace|CloudState)'
```

#### Release Gate 3D: Live Cloudflare Staging Account Cutover Test (Pre-Release)

Before tagging `v1.0.0`, CI runs an automated staging workflow against a real Cloudflare staging account verifying primitives that local Miniflare mocks cannot fully replicate:
1. Full `terraform/bootstrap` Phase 1 → Phase 2 cutover (`cloud {}` migration + zero-diff plan) against real **Cloudflare Access**, **D1 Global Read Replication**, **Secrets Store (`PQ_KEK_PRIV_V1` single active Hybrid PQ root slot)**, **R2 lifecycle rules + native SSE-C**, and real **Cloudflare Containers (single lean `tf-runner` `linux/amd64` microVM resolving & SHA-256/signature verifying pinned Terraform `>1.17` on startup, running `backend "http"` + `terraform -json`)**.
2. End-to-end `AuditSinkDO` → R2 `.jsonl.gz` flush & daily manifest verification + direct `aws s3api get-object --sse-customer-algorithm AES256` / `backend "s3"` break-glass recovery against the live R2 bucket.
3. Clean teardown of ephemeral staging workspaces.

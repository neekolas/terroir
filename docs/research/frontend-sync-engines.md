# Frontend Sync Engines & Real-Time UI Architecture for a Serverless Terraform Cloud on Cloudflare Workers + Durable Objects

*Research Report · December 2026*  
*Target Stack: Cloudflare Workers (`workerd`), Durable Objects (SQLite + WebSocket Hibernation), D1, R2, React / Vite*

---

## Executive Summary

Building a **Vercel / Linear-caliber UI** for a self-hosted Terraform Cloud replacement (`tfe.v2`-compatible control plane, workspace locking, remote runs, policy checks, approvals, secrets, and multi-megabyte plan/apply logs) on Cloudflare Workers + Durable Objects exposes a fundamental architectural split:

1. **Structured Control-Plane State** (projects, workspaces, lock state, active/recent runs, variable *metadata*, drift status, approvals, audit summaries) needs **sub-millisecond local queries, instant optimistic UI, strict server-enforced project/workspace RBAC, and <100 ms live status updates** triggered mostly by *server-side* actors (stock Terraform CLI, GitHub PR webhooks, and remote runners).
2. **Unstructured Streaming Artifacts** (raw ANSI plan/apply logs and `terraform plan -json` NDJSON streams) are large (MBs to tens of MBs), append-only, immutable once finished, and **must never pass through a relational sync engine or event-sourced client database**.

### Verdict

* **Primary Recommendation — Hybrid Architecture: TanStack DB + Cloudflare Durable Objects (WebSocket Hibernation / PartyServer) + Dedicated Log Pipeline (`RunLogDO` + R2 Range Fetch).**  
  Use **`@tanstack/react-db`** (Differential Dataflow `d2ts` live queries + optimistic mutations) paired with a thin, RBAC-enforcing **Cloudflare Durable Objects WebSocket sync adapter** (`createCollection` with `begin/write/commit`) and **`@tanstack/query-db-collection`** for paginated historical views, hosted on **TanStack Start / TanStack Router + `@cloudflare/vite-plugin`**. Stream live Terraform logs separately over a dedicated per-run `RunLogDO` WebSocket (hot path) and Cloudflare R2 HTTP Range Requests (cold path).
* **Runner-Up — LiveStore (`@livestore/sync-cf`) with Store-per-Workspace + Separate Org Catalog API + Dedicated Log Pipeline.**  
  LiveStore has the strongest first-party Cloudflare Durable Objects adapter (`@livestore/sync-cf` + `@livestore/adapter-cloudflare`), but its **whole-store event-log sync boundary**, **Effect 4 coupling**, **300–500 KB gzipped SQLite WASM payload**, and **lack of native row-level RBAC / partial sync** create major friction for cross-workspace dashboards and server-authoritative Terraform workflows.
* **Pragmatic Escape Hatch:** Because our primary architecture uses TanStack DB's sync-agnostic collection layer over a custom DO WebSocket delta protocol you own (~200 LOC), any collection can transparently start on (or fall back to) **TanStack Query + DO WebSocket cache patching** with zero backend rewrites.

---

## Domain Constraints of a Terraform Cloud Control Plane

Before comparing engines, four properties of Terraform Cloud distinguish it sharply from collaborative document editors (Notion/Figma) or issue trackers (Linear):

1. **Predominantly Server-Authoritative Writes:** Unlike a local-first note app where browsers originate 95% of writes, most state transitions in a Terraform control plane originate from **outside the browser** — stock `terraform` CLI calls (`tfe.v2`), GitHub PR webhooks, CI tokens, drift schedulers, and container runners updating run phases (`pending → planning → planned → policy_checking → awaiting_confirmation → applying → applied`).
2. **Hard Serialization & No Offline-Conflict Merging on Critical Actions:** You cannot "CRDT-merge" two offline users clicking *Apply* or *Force Unlock* on a workspace. The authoritative **Workspace Durable Object** must serialize state locks, lineage/serial checks, and run queues strictly server-side. Optimistic UI is still valuable for low-risk UX (renaming workspaces, editing tags/descriptions, toggling auto-apply, queuing runs with pending indicators), provided rejected mutations roll back cleanly.
3. **Strict Granular RBAC & Write-Only Secrets:** A single organization has multiple teams with per-project and per-workspace permissions (`read`, `plan`, `write`, `admin`). Unauthorized users **must never receive metadata** (names, run outputs, variable keys) for restricted workspaces in their browser cache, and sensitive variable values must never leave the server in plaintext. Permission revocations must take effect immediately.
4. **High-Volume Streaming Logs:** A single `terraform plan` or `apply` on a large AWS/GCP stack can emit 5–50 MB of ANSI text and structured JSON. Syncing log lines as relational rows or event-log entries will bloat Durable Object SQLite (10 GB per-DO cap), degrade cold-start replay, and OOM browser tabs.

---

## Deep Evaluation 1: LiveStore (`https://livestore.dev/`)

### 1.1 Core Architecture
LiveStore is an open-source, local-first, event-sourced reactive database built on **client-side SQLite WASM** (`@livestore/wa-sqlite`) and **Effect-TS** (upgraded to **Effect 4** in v0.5).

* **Event Sourcing + Materializers:** Every mutation commits a strongly typed event (defined via Effect Schema) to an append-only local event log. Deterministic **materializers** project events into local SQLite tables.
* **Browser Runtime (`@livestore/adapter-web`):** Runs SQLite inside a Web Worker backed by **OPFS (Origin Private File System)** (with IndexedDB fallback) and coordinates across browser tabs via a **SharedWorker**.
* **Reactivity (`@livestore/react`):** Components subscribe via `useQuery` against local SQLite queries, yielding instant local reads and synchronous UI updates.
* **Multi-Store API (v0.5):** Replaced the older single global `<LiveStoreProvider>` with **`StoreRegistry` / `StoreRegistryProvider`** and `useStore({ storeId, schema, adapter })`, enabling multiple isolated stores to be mounted, preloaded, and garbage-collected within a single React tree.

### 1.2 Native Cloudflare Workers + Durable Objects Support (`@livestore/sync-cf`)
LiveStore offers the best **first-party Cloudflare integration** of any local-first sync engine:

* **Packages:** `@livestore/sync-cf`, `@livestore/sync-cf/cf-worker`, and `@livestore/adapter-cloudflare`.
* **Backend Factory (`makeDurableObject`):** Creates a Durable Object sync backend keyed by `storeId`. Defaults to **Durable Object SQLite** (`eventlog_{PERSISTENCE_FORMAT_VERSION}_{storeId}`) with explicit opt-in for Cloudflare D1 (`storage: { _tag: 'd1', binding: '...' }`).
* **Three First-Party Transports:**
  1. **WebSocket Transport (`makeWsSync`):** Bidirectional real-time push/pull with automatic reconnect, message chunking, and exponential backoff (`IsOfflineError`, 1s → 30s jittered).
  2. **HTTP Transport (`makeHttpSync`):** Request/response fallback with configurable polling (`livePull.pollInterval`).
  3. **Durable Object RPC (`makeDoRpcSync`):** Direct Worker/DO-to-DO RPC using a fresh stub getter (`getSyncBackendStub: () => stub` in v0.5) to self-heal broken stubs.
* **WebSocket Hibernation Support:** Explicitly engineered for Cloudflare's Hibernation API. Live subscriptions survive DO eviction/hibernation, and `forwardHeaders` persists request headers/cookies inside WebSocket attachments so `context.headers` remains available in `onPush` / `onPull` after waking from hibernation.
* **Server-Side Stores (`@livestore/adapter-cloudflare`):** Using `createStoreDoPromise`, a Cloudflare Durable Object can materialize and commit to a LiveStore store directly on the server — meaning `tfe.v2` CLI handlers and runner callbacks *can* push run/lock events into LiveStore without a browser client.

### 1.3 Multi-User Auth & Granular Per-Project/Workspace RBAC (Critical Weakness)
LiveStore's security boundary is the **`storeId`**. Every client authorized to pull from a `storeId` downloads and replays **the entire event log for that store**. As of late 2026, LiveStore does **not** support row-level partial sync or server-filtered queries within a single store, and official auth/RBAC documentation sections in `docs.livestore.dev` remain incomplete/TODO.

This forces an uncomfortable architectural choice for a Terraform Cloud app:

| Store Partitioning Strategy | How It Works | Fatal Flaw / Trade-off for Terraform Cloud |
| :--- | :--- | :--- |
| **A. Single Org Store** (`storeId = "org"`) | All projects, workspaces, runs, and variable metadata live in one DO event log. | **Breaks RBAC.** Every org member's browser downloads the full event log for *all* workspaces, leaking unauthorized project/workspace names, run metadata, and variable keys. Unacceptable for granular team RBAC. |
| **B. Store-per-Workspace** (`storeId = "ws:<id>"`) | Worker authenticates requests & `validatePayload` checks workspace membership before routing to `WorkspaceSyncDO`. | **Breaks the Org Dashboard.** A Linear/Vercel-style org overview showing 100–500 workspaces with live run statuses, drift badges, and instant cross-workspace search cannot practically mount 200 SQLite WASM OPFS databases + 200 WebSockets in one tab via `StoreRegistry`. You must build a *second*, non-LiveStore org catalog API/push layer anyway. |
| **C. Store-per-User** (`storeId = "user:<id>"`) | Server fans out authorized workspace events into each user's personal store. | **N-way write amplification & state drift.** Every run status update must be replicated into *N* user DO SQLite event logs, and revoking a user's workspace access requires rewriting/rebuilding their event log from scratch. |

Even inside a **Store-per-Workspace** boundary, **write-side RBAC** requires care: a user with `read` or `plan` permissions can pull the workspace store, so `makeDurableObject({ validatePayload, onPush })` must inspect every pushed event type (`workspace.approveRun`, `variable.upsert`, `workspace.unlock`) against the user's current role and reject unauthorized pushes — forcing custom rollback/reconciliation UX when an optimistic local commit is rejected by `onPush`.

### 1.4 Streaming Terraform Plan/Apply Logs
LiveStore is **unsuited** for Terraform plan/apply log streams:
* Committing thousands of log chunks as LiveStore events bloats both the DO SQLite event log (capped at **10 GB** per DO) and every viewer's browser OPFS SQLite database.
* Event-sourced state rebuilds (`stateRebuildBatchSize`) replay history from the log; large text payloads severely degrade cold-start sync times for new viewers.
* Even LiveStore's own documentation recommends keeping large binary/unstructured payloads in external object storage (R2) and storing only metadata/pointers inside the store.

### 1.5 Bundle Size, Offline Behavior, & Production Readiness (Late 2026)
* **Bundle Footprint:** Embedding `@livestore/wa-sqlite` (~100–150 KB gzipped alone) plus Effect 4, reactive runtime, and sync client brings total weight to **~300–500 KB gzipped (~1 MB+ uncompressed)**. Must be dynamically imported off the critical path to preserve fast initial TTI.
* **Browser Storage Quirks:** Relies on OPFS (`createSyncAccessHandle`) + SharedWorker; Safari OPFS edge cases and mobile browser WASM memory ceilings require fallback testing.
* **Schema Evolution:** Event sourcing avoids destructive SQL `ALTER TABLE` migrations on client caches (materializers project old + new events, with `unknownEventHandling` for forward compatibility), *but* immutable historical events must be supported by materializers forever unless log compaction/snapshotting is manually introduced.
* **Maturity & Risk:** Currently **v0.5 beta** with significant breaking changes between 0.4 → 0.5 (Effect 3 → Effect 4 migration, `store.commit` API changes, `StoreRegistry` overhaul, stub getter changes). Deep **Effect-TS** coupling imposes a high onboarding tax if the team isn't already standardized on Effect.

---

## Deep Evaluation 2: TanStack DB (`https://tanstack.com/db`)

### 2.1 Core Architecture
TanStack DB is a **sync-agnostic reactive client-side data store** built by the TanStack team (in collaboration with ElectricSQL engineers) that extends TanStack Query with local-first performance primitives:

1. **Collections (`createCollection`):** Normalized, typed in-memory stores validated via **Standard Schema** (Zod, Valibot, ArkType, or Effect). Collections can optionally persist locally to SQLite/OPFS (`@tanstack/browser-db-sqlite-persistence`, introduced in v0.6.0) or LocalStorage/IndexedDB, without *requiring* SQLite WASM on the critical path.
2. **Differential Dataflow Live Queries (`useLiveQuery` + `d2ts`):** Instead of re-running `.filter().sort()` or SQLite WASM queries on every update, TanStack DB compiles fluent SQL-like queries (`from`, `join`, `where`, `orderBy`, `groupBy`, `limit`) into an incremental **differential dataflow** graph (`d2ts`). Updating a single row in a sorted 100,000-row collection executes in **~0.7 ms** on modern hardware, enabling instant cross-collection joins (`workspaces` JOIN `projects` JOIN `activeRuns`) with zero UI jank.
3. **Optimistic Transactional Mutations:** Built-in `collection.insert()`, `collection.update()`, `collection.delete()`, plus `createOptimisticAction` and `createTransaction`. Writes apply instantaneously to local query results (exposing `$hasPendingWrites` metadata for subtle pending indicators) and execute async server handlers (`onInsert`, `onUpdate`, `onDelete`), **automatically rolling back** optimistic state if the server rejects an RBAC check or lock precondition.

### 2.2 Sync Transports & Cloudflare Durable Objects Pairing
Because TanStack DB decouples the **client query/optimistic engine** from the **transport protocol**, it pairs natively with Cloudflare Workers + Durable Objects without requiring Postgres:

* **Custom Collection Sync API (`sync`):** Any collection can be backed by a custom real-time transport in ~50 lines of TypeScript using five primitives:
  * `begin()` — start an atomic batch
  * `write({ type: 'insert' | 'update' | 'delete', value, previousValue })` — stage deltas
  * `commit()` — atomically apply deltas to the differential dataflow graph
  * `markReady()` — signal initial snapshot hydration complete
  * `fail(error)` — report fatal sync errors
  * Returns a cleanup function to unsubscribe/close sockets.
* **Hybrid Collection Strategy:** You can mix collection types freely in the same app and join them seamlessly via `useLiveQuery`:
  * **DO WebSocket Collections** (custom `sync` over Cloudflare WebSocket Hibernation / PartyServer) for hot real-time entities (`projects`, `workspaces`, `activeRuns`, `workspaceVariablesMeta`).
  * **Query Collections (`@tanstack/query-db-collection`)** wrapping standard TanStack Query HTTP fetchers for cold/paginated datasets (`stateVersions`, `historicalRuns`, `auditLogs`, `moduleRegistry`).
  * **Server-Side Persistence Adapter:** TanStack DB v0.6.0 even shipped `@tanstack/cloudflare-durable-objects-db-sqlite-persistence` for Durable Object SQLite storage, though direct DO SQLite (`ctx.storage.sql` / Drizzle ORM on DO SQLite) remains equally clean and zero-abstraction on the backend.

### 2.3 Granular RBAC, Partial Sync (`loadSubset`), & Revocation
This is where TanStack DB decisively beats whole-store event-log engines for a Terraform Cloud app:

* **Strict Server-Side RBAC Filtering:** The client never receives an unfiltered database or event log. Initial snapshots and `loadSubset` requests hit a Cloudflare Worker / DO endpoint that verifies the user's SSO session/JWT and team memberships, returning **only** rows for authorized projects and workspaces (and stripping sensitive variable values).
* **Three Sync Modes (`syncMode`):**
  * **`eager`:** Hydrate all authorized `projects` and `workspaces` (typically 10–2,000 rows for one org) upfront -> instant Cmd+K switcher, instant search/filtering, zero loading spinners when switching workspaces.
  * **`progressive`:** Immediately fulfill the active route's query subset (`limit(25)` recent runs for the current workspace) for ~100 ms first paint, then hydrate the broader working set in the background.
  * **`on-demand`:** Push client `where`, `orderBy`, `limit`, and `offset` clauses down to the server as structured ASTs (`ctx.meta.loadSubsetOptions`) for massive tables like historical runs or audit logs, fetching only deltas when pagination or filters widen.
* **Instant Real-Time Permission Revocation:** When an admin removes a team's access to a workspace, the `OrgHubDO` immediately sends a `{ type: 'delete', key: workspaceId }` delta over the affected users' WebSockets -> the workspace disappears from their live UI and client memory in <50 ms.

### 2.4 Streaming Terraform Logs
Like LiveStore, TanStack DB should **not** store raw log lines in reactive collections. Instead:
* Keep `run` metadata (`id`, `workspaceId`, `status`, `planSummary`, `logByteLength`, `logComplete`) in a TanStack DB collection so status badges, sidebar spinners, and resource diff counts (`+4 ~2 -1`) update reactively everywhere in real time.
* Mount a dedicated log viewer hook (`useRunLogStream(runId)`) only when a user opens a run detail view, reading from `RunLogDO` (live WebSocket) or R2 Range Fetch (completed run) into a ring/chunk buffer rendered with `@tanstack/react-virtual`.

### 2.5 Integration with TanStack Start / TanStack Router + Vite on Cloudflare Workers
* **First-Class Cloudflare Support:** Using `@cloudflare/vite-plugin` (`viteEnvironment: { name: 'ssr' }`) with `@tanstack/react-start` and `wrangler.jsonc` (`compatibility_flags: ["nodejs_compat"]`, `main: "@tanstack/react-start/server-entry"`), the entire app — SSR, route loaders, `createServerFn` RPCs accessing `import { env } from "cloudflare:workers"`, and Durable Object classes — runs locally in `workerd` via `vite dev` and deploys as a single Cloudflare Worker bundle.
* **Lighter Bundle & Faster Startup:** Pure TypeScript (`@tanstack/db`, `@tanstack/react-db`, `d2ts`) avoids loading a 150 KB+ WASM SQLite binary on initial page load; persistence via OPFS/SQLite is strictly opt-in if offline reload persistence is later desired.
* **Maturity & Risk (Late 2026):** Progressed rapidly from v0.6.0 (March 2026) into **`1.0.0-rc`** releases in fall 2026. While still finalizing 1.0, its architecture is **non-invasive**: your backend speaks standard HTTP + JSON WebSocket deltas, and `@tanstack/query-db-collection` wraps battle-tested TanStack Query. Risk of vendor/protocol lock-in is near zero.

---

## Deep Evaluation 3: Key Alternatives Compared

### 3.1 Rocicorp Zero (`https://zero.rocicorp.dev/`) & ElectricSQL (`https://electric-sql.com/`)
Both Zero and ElectricSQL are world-class sync engines — **if your backend database is PostgreSQL**:

* **PostgreSQL Logical Replication Dependency:** Both require PostgreSQL (`wal_level = logical`) and run a stateful sync daemon (`zero-cache` for Zero; the Electric sync service for ElectricSQL) that continuously tails Postgres WAL streams.
* **Incompatibility with Serverless `workerd`:** Neither `zero-cache` nor the Electric sync service can run inside Cloudflare Workers or Durable Objects. Adopting either forces you to run **external managed Postgres** (e.g., Neon, RDS, Supabase) **plus always-on container/VM infrastructure** (Fly.io, AWS ECS, or persistent Cloudflare Containers) — directly conflicting with a serverless, scale-to-zero Cloudflare Workers + Durable Objects architecture.
* **Auth & Permissions Comparison:**
  * **Zero** (moving into beta in 2026) has an excellent developer experience: **Synced Queries (ZQL)** scoped on the server for read permissions + **Custom Mutators** (`defineMutator` with `tx.location === 'server'`) for server-authoritative TypeScript write permissions.
  * **ElectricSQL** focuses strictly on the **read path** via HTTP **Shapes** (`GET /v1/shape`) fronted by an **Auth Proxy** (which can be a Cloudflare Worker injecting `where` clauses per JWT), paired cleanly with **TanStack DB (`@tanstack/electric-db-collection`)** for client queries and standard API endpoints for writes.
* **When to Revisit:** If the organization later decides to standardize on Neon/RDS PostgreSQL as its control-plane database rather than D1/DO SQLite, **ElectricSQL + TanStack DB** (or **Zero**) immediately becomes a top contender — and if you already chose TanStack DB on the frontend, swapping your custom DO sync adapter for `electricCollectionOptions` requires almost zero UI component changes!

### 3.2 Cloudflare Agents SDK (`@cloudflare/agents`) / PartyServer (`partyserver`) + TanStack Query/DB
* **What They Provide:** **PartyServer** wraps Cloudflare Durable Objects with ergonomic WebSocket Hibernation (`hibernate: true`), routing, `onConnect`/`onMessage`, and resilient auto-reconnecting browser sockets via **`partysocket`**. The **Cloudflare Agents SDK (`@cloudflare/agents`)** extends PartyServer with `this.state` / `this.setState()` (persisted to DO SQLite `cf_agents_state`), `this.sql`, RPC methods, and React `useAgent` hooks.
* **Why Raw `useAgent` Alone Falls Short:** `this.setState()` syncs a single JSON state document per DO instance. It does **not** give you normalized relational collections, cross-workspace joins (`workspaces` + `projects` + `runs`), incremental differential dataflow filtering over thousands of rows, or declarative optimistic rollback transactions.
* **Why PartyServer + TanStack DB Is a Dream Pairing:** Use **PartyServer / PartySocket** (or thin native DO WebSocket Hibernation) as the *transport plumbing* (reconnection, hibernation, heartbeats, routing) and **TanStack DB** as the *client relational state & optimistic UI engine*!

### 3.3 Plain TanStack Query + DO WebSocket Push (Minimalist Baseline)
* Instead of TanStack DB, a DO WebSocket pushes `{ entity, id, patch }` messages that manually call `queryClient.setQueryData(...)` or `queryClient.invalidateQueries(...)`.
* **Pros:** Maximum stability (TanStack Query v5 is rock solid), smallest bundle.
* **Cons:** Manual cache normalization across multiple query keys (`['workspaces']`, `['project', id, 'workspaces']`, `['workspace', id]`) gets brittle and verbose fast; cross-entity joins and instant client-side search/sort across 1,000+ rows require manual `useMemo` pipelines.
* **Key Insight:** Because TanStack DB's `@tanstack/query-db-collection` builds directly on TanStack Query, adopting TanStack DB solves the cache-normalization and live-join problem cleanly while sharing the exact same DO WebSocket protocol.

---

## Side-by-Side Comparison Matrix (10 Criteria)

| Criterion | **TanStack DB + DO WebSocket + Log Pipeline** *(Recommended)* | **LiveStore (`@livestore/sync-cf`) + Log Pipeline** *(Runner-Up)* | **PartyServer / Agents + TanStack Query** *(Minimalist Baseline)* | **Zero / ElectricSQL** *(Postgres-Backed)* |
| :--- | :--- | :--- | :--- | :--- |
| **1. Cloudflare / `workerd` Native Fit** | **Excellent.** 100% Workers + DO SQLite + D1 + R2 + WebSocket Hibernation; zero external DBs or VMs. | **Excellent.** First-party `@livestore/sync-cf` & `@livestore/adapter-cloudflare` with DO SQLite, DO-RPC, and Hibernation. | **Excellent.** Built by/for Cloudflare (`partyserver`, `@cloudflare/agents`, native Hibernation). | **Poor.** Requires external PostgreSQL (logical replication) + always-on sync daemon outside `workerd`. |
| **2. RBAC & Data Scoping** | **Excellent.** Server filters snapshots, `loadSubset` queries, and WS deltas per user/team; instant revocation tombstones; secrets never leave server. | **Weak.** Store-level (`storeId`) sync boundary only; no row-level partial sync; forces awkward store-per-workspace vs org dashboard split. | **Excellent.** Full server control over every REST query and WebSocket message fan-out. | **Very Good.** Zero Synced Queries / Electric Auth Proxy enforce row-level read scoping cleanly. |
| **3. Real-Time Run Status Latency** | **Excellent (<50 ms).** `WorkspaceDO` → `OrgHubDO` DO-RPC → Hibernated WS push → `d2ts` incremental UI update. | **Excellent (<50 ms)** *within* an open workspace store; requires separate push mechanism for org-wide dashboard. | **Very Good (~50–150 ms).** Direct WS patch is <50 ms; `invalidateQueries` triggers an extra HTTP round-trip. | **Very Good (~50–150 ms).** Postgres commit → WAL replication → sync server → WS/HTTP stream. |
| **4. Streaming Large Terraform Logs** | **Excellent (Hybrid).** Dedicated `RunLogDO` WS hot path + R2 Range Fetch cold path; keeps relational sync tiny. | **Excellent only if bypassed.** Must use same separate `RunLogDO` + R2 pipeline; putting logs in event log breaks DO/OPFS limits. | **Excellent (Hybrid).** Same dedicated `RunLogDO` + R2 Range Fetch pipeline. | **Excellent only if bypassed.** Same rule: never push multi-MB logs through Postgres WAL sync. |
| **5. Optimistic UI & Linear-Like Feel** | **Excellent.** Sub-ms `d2ts` live queries (`~0.7 ms` on 100k rows), cross-collection joins, automatic optimistic rollbacks (`$hasPendingWrites`). | **Excellent** for single-store local SQLite reads/writes; degrades if bouncing across many isolated workspace stores. | **Good.** Instant where `setQueryData` is hand-coded, but lacks cross-query normalization and live joins. | **Excellent.** Instant local reads and optimistic writes (Zero Custom Mutators / Electric + TanStack DB). |
| **6. Bundle & Startup Speed** | **Very Good.** Pure TS (`d2ts`), tree-shakeable, no mandatory WASM; `progressive` mode gives ~100 ms first paint. | **Fair / Heavy.** ~300–500 KB gzipped (~1 MB+ raw) due to `wa-sqlite` WASM + Effect 4 + worker/OPFS bootstrap. | **Best.** Smallest JS payload (~15–25 KB gzipped for Query + PartySocket); zero WASM or worker init. | **Good to Fair.** Electric + TanStack DB is lightweight; Zero client + local store adds moderate weight. |
| **7. TypeScript DX** | **Excellent.** Standard Schema (Zod/Valibot), Drizzle/Kysely-like fluent live queries, native TanStack Start integration. | **Polarizing.** Ultra-typed if your team loves **Effect 4**; steep learning curve and ecosystem lock-in otherwise. | **Very Good.** Familiar React/TS idioms, though manual multi-key cache updates create boilerplate. | **Excellent.** Strongly typed schema-driven queries (ZQL / Drizzle + Standard Schema). |
| **8. Schema Migrations** | **Simple.** Standard relational SQL migrations on DO SQLite / D1; client collections are ephemeral/re-hydratable by default. | **Double-Edged.** No client SQL migrations needed (materializers rebuild from event log), *but* immutable historical events must be supported forever. | **Simple.** Standard SQL migrations on DO SQLite / D1; stateless client caches invalidate cleanly. | **Moderate.** Postgres migrations + replication slot / shape invalidation coordination. |
| **9. Maturity & Risk (Late 2026)** | **Low-Moderate Risk.** `1.0.0-rc` in late 2026; non-invasive architecture with zero-rewrite fallback to TanStack Query. | **High Risk.** `v0.5` beta with breaking changes (0.4→0.5), Effect 4 lock-in, incomplete auth/RBAC docs. | **Very Low Risk.** TanStack Query v5 and Cloudflare DO WebSocket Hibernation are battle-tested in production. | **Moderate Risk.** Electric is production-proven for HTTP shapes; Zero is beta in 2026; higher infra ops burden. |
| **10. Overall Architecture Complexity** | **Moderate.** ~200–300 LOC custom DO WebSocket sync protocol + `OrgHubDO` RBAC fan-out + `RunLogDO` log pipeline. | **High.** Managing `StoreRegistry` + store-per-workspace + separate org index + Effect 4 + `onPush` RBAC + `RunLogDO`. | **Low-Moderate.** Same DO backend, less client sync abstraction, more manual cache-update code in UI. | **High (Infra).** Adds Postgres HA, connection pooling, and external sync-server hosting/monitoring. |

---

## Primary Recommendation & Concrete Architecture

### Recommended Stack
* **Frontend Framework & SSR:** **TanStack Start / TanStack Router + React + Vite** deployed via **`@cloudflare/vite-plugin`** (single Worker deployment with `nodejs_compat`).
* **Structured State Sync:** **TanStack DB (`@tanstack/react-db`, `@tanstack/query-db-collection`)** with a lightweight custom **Cloudflare Durable Objects WebSocket Hibernation** sync adapter (optionally using **`partysocket`** for client reconnection/backoff).
* **Authoritative Backend & Storage:**
  * **Cloudflare D1:** Global control-plane relational tables (`users`, `teams`, `team_memberships`, `projects`, `project_team_roles`, `workspace_team_roles`, and a denormalized workspace/run index for RBAC-filtered cold queries and audit logs).
  * **`WorkspaceDO` (1 DO per `workspaceId`, DO SQLite):** Strict single-threaded authority for Terraform state locks, state version lineage/serial checks, run queue state machine, encrypted variables, and `tfe.v2` CLI operations.
  * **`OrgHubDO` (1 DO for single-org internal deployment, DO SQLite + WebSocket Hibernation):** Manages up to **32,768 concurrent user WebSockets** (zero idle duration billing via Hibernation) and fans out RBAC-filtered entity deltas from `WorkspaceDO` to connected browser tabs over **1 multiplexed WebSocket per tab**.
  * **`RunLogDO` (1 ephemeral DO per active `runId`) + Cloudflare R2:** Handles live chunk streaming while a run is executing, then flushes immutable logs + byte-offset line index to R2 for range-fetched historical viewing.

### System Architecture Diagram

```mermaid
flowchart TB
    subgraph Browser["Browser Client (TanStack Start + React + Vite)"]
        UI["Vercel/Linear-Style UI<br/>(Cmd+K, Live Runs, Virtualized Logs)"]
        TSDB["TanStack DB (d2ts Live Queries)<br/>Collections: projects, workspaces, runs, varsMeta"]
        LogHook["useRunLogStream(runId)<br/>(Ring Buffer + @tanstack/react-virtual)"]
        UI --> TSDB
        UI --> LogHook
    end

    subgraph Edge["Cloudflare Worker Gateway (workerd)"]
        Auth["AuthN / SSO / JWT + RBAC Middleware"]
        TFE["tfe.v2 CLI API + GitHub Webhooks"]
        API["REST / createServerFn + R2 Range Proxy"]
    end

    subgraph DOs["Cloudflare Durable Objects (DO SQLite + Hibernation)"]
        OrgHub["OrgHubDO (1 per Org)<br/>Multiplexed Hibernated WS<br/>RBAC-Filtered Delta Fan-Out"]
        WsDO["WorkspaceDO (1 per Workspace)<br/>Locks, Serial Checks, Run Queue,<br/>Encrypted Vars, State Machine"]
        LogDO["RunLogDO (1 per Active Run)<br/>Live Log Chunk Buffer & WS Fan-Out"]
    end

    subgraph Storage["Serverless Persistence & Compute"]
        D1[("Cloudflare D1<br/>Users, Teams, RBAC, Index, Audit")]
        R2[("Cloudflare R2<br/>Encrypted TF State, Plan Binaries,<br/>Immutable Run Logs")]
        Runner["Terraform / OpenTofu Runner<br/>(Cloudflare Containers / Ephemeral Worker)"]
    end

    TSDB <-->|"1 Multiplexed WS (Deltas)"| Auth
    TSDB <-->|"Initial Snapshot / loadSubset / Mutations"| Auth
    LogHook <-->|"Live Log WS (?afterSeq=N)"| Auth
    LogHook -->|"Completed Log Range Fetch"| API

    Auth --> OrgHub
    Auth --> API
    TFE --> WsDO
    API --> D1
    API --> WsDO
    API --> R2
    Auth --> LogDO

    WsDO -->|"DO-RPC: notifyDelta(projectId, wsId, row)"| OrgHub
    WsDO -->|"Persist Encrypted State & Plans"| R2
    WsDO -->|"Dispatch Run"| Runner
    Runner -->|"Status Callbacks"| WsDO
    Runner -->|"Stream Log Chunks (100-250ms batch)"| LogDO
    LogDO -->|"On Complete: Flush Final Log + Index"| R2
```

---

### How the Three Critical Flows Work Together

#### 1. RBAC-Enforced Multiplexed WebSocket Fan-Out (`OrgHubDO`)
Cloudflare's WebSocket Hibernation API allows up to **32,768 WebSockets per DO**, **10 tags per socket**, and **16 KiB per `ws.serializeAttachment()`**. Because a user may access dozens of workspaces (exceeding the 10-tag limit), keep tags coarse (e.g., `user:<userId>`) and store lightweight identity metadata (`{ userId, roleVersion, activeWorkspaceId }`) in `serializeAttachment`, checking the user's authorized workspace set cached in `OrgHubDO`'s local SQLite table:

```typescript
// OrgHubDO (Cloudflare Durable Object with WebSocket Hibernation)
import { DurableObject } from "cloudflare:workers";

interface WsAttachment {
  userId: string;
  subscribedWorkspaceId: string | null; // optional detail view subscription
}

export interface EntityDelta {
  seq: number;
  collection: "projects" | "workspaces" | "runs" | "variables_meta";
  op: "insert" | "update" | "delete";
  projectId: string;
  workspaceId?: string;
  key: string;
  row?: Record<string, unknown>;
}

export class OrgHubDO extends DurableObject<Env> {
  // Called by Worker after validating SSO session / JWT
  async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get("X-Auth-User-Id");
    if (!userId) return new Response("Unauthorized", { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Hibernatable WebSocket: zero idle CPU billing!
    this.ctx.acceptWebSocket(server, [`user:${userId}`]);
    server.serializeAttachment({
      userId,
      subscribedWorkspaceId: null,
    } satisfies WsAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  // Client updates which workspace detail page it is currently viewing
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const msg = JSON.parse(String(raw));
    const att = ws.deserializeAttachment() as WsAttachment;
    if (msg.type === "SUBSCRIBE_WORKSPACE") {
      // Verify read permission before attaching workspace detail scope
      if (this.canReadWorkspace(att.userId, msg.workspaceId)) {
        ws.serializeAttachment({ ...att, subscribedWorkspaceId: msg.workspaceId });
      }
    }
  }

  // Called via DO-RPC by WorkspaceDO whenever CLI, Runner, Webhook, or UI mutates state
  async notifyDelta(delta: EntityDelta): Promise<void> {
    const authorizedUserIds = this.getAuthorizedUserIds(delta.projectId, delta.workspaceId);

    for (const userId of authorizedUserIds) {
      for (const ws of this.ctx.getWebSockets(`user:${userId}`)) {
        const att = ws.deserializeAttachment() as WsAttachment;
        // Always push org-wide entities; gate detail-only entities to active viewers
        const isDetailOnly = delta.collection === "variables_meta";
        if (isDetailOnly && att.subscribedWorkspaceId !== delta.workspaceId) continue;

        ws.send(JSON.stringify({ type: "DELTA", delta }));
      }
    }
  }

  // Called via DO-RPC immediately when an admin revokes a team/user permission
  async notifyPermissionRevoked(userId: string, revokedWorkspaceIds: string[]): Promise<void> {
    for (const ws of this.ctx.getWebSockets(`user:${userId}`)) {
      for (const workspaceId of revokedWorkspaceIds) {
        ws.send(JSON.stringify({
          type: "DELTA",
          delta: { collection: "workspaces", op: "delete", key: workspaceId },
        }));
      }
    }
  }
}
```

#### 2. TanStack DB Custom Collection + Optimistic Mutations with Server-Authoritative Rollback
On the client, a single shared `OrgSyncSocket` (backed by `PartySocket` with jittered reconnection + `?sinceSeq=` catch-up) feeds multiple TanStack DB collections. Live queries join `projects`, `workspaces`, and `runs` in <1 ms:

```typescript
// Client: workspacesCollection.ts
import { createCollection } from "@tanstack/react-db";
import { z } from "zod";
import { orgSyncSocket } from "./orgSyncSocket";

const WorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  locked: z.boolean(),
  autoApply: z.boolean(),
  currentRunId: z.string().nullable(),
  currentRunStatus: z.string().nullable(),
  driftStatus: z.enum(["clean", "drifted", "unknown"]),
  updatedAt: z.number(),
});

export type Workspace = z.infer<typeof WorkspaceSchema>;

export const workspacesCollection = createCollection<Workspace, string>({
  id: "workspaces",
  schema: WorkspaceSchema,
  getKey: (w) => w.id,

  // Inbound sync: initial RBAC-filtered snapshot + live DO WebSocket deltas
  sync: ({ begin, write, commit, markReady, fail }) => {
    let active = true;

    (async () => {
      try {
        const res = await fetch("/api/sync/workspaces"); // Worker checks JWT + team RBAC
        if (!res.ok) throw new Error(`Sync snapshot failed: ${res.status}`);
        const { rows, seq } = await res.json();
        if (!active) return;

        begin();
        for (const row of rows) write({ type: "insert", value: row });
        commit();
        markReady();

        orgSyncSocket.ensureConnected(seq);
      } catch (err) {
        fail(err as Error);
      }
    })();

    const unsubscribe = orgSyncSocket.onDelta("workspaces", (delta) => {
      begin();
      if (delta.op === "delete") {
        write({ type: "delete", value: { id: delta.key } as Workspace });
      } else {
        write({ type: delta.op, value: delta.row as Workspace });
      }
      commit();
    });

    return () => {
      active = false;
      unsubscribe();
    };
  },

  // Outbound mutations: optimistic in UI, authoritatively validated in WorkspaceDO
  onUpdate: async ({ transaction }) => {
    await Promise.all(
      transaction.mutations.map(async (m) => {
        const res = await fetch(`/api/workspaces/${m.original.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(m.changes),
        });
        // Throwing here automatically rolls back TanStack DB's optimistic state!
        if (!res.ok) throw new Error(await res.text());
      })
    );
  },
});
```

And any dashboard view gets Linear-like cross-collection reactivity automatically:

```tsx
const { data: rows } = useLiveQuery((q) =>
  q
    .from({ ws: workspacesCollection })
    .join({ proj: projectsCollection }, ({ ws, proj }) => eq(ws.projectId, proj.id))
    .where(({ ws }) => (onlyDrifted ? eq(ws.driftStatus, "drifted") : true))
    .orderBy(({ ws }) => ws.updatedAt, "desc")
);
```

#### 3. Two-Phase Terraform Log Streaming (`RunLogDO` Hot Path → R2 Range Fetch Cold Path)
Keeping log streaming strictly out of both `WorkspaceDO` and TanStack DB prevents lock contention and memory bloat:

1. **Hot Path (Active Run):**
   * The Terraform/OpenTofu runner batches stdout/stderr or `-json` lines every **100–250 ms** (or 8–16 KB) and POSTs/streams numbered chunks `(seq, byteOffset, text)` to **`RunLogDO`** (keyed by `runId`).
   * `RunLogDO` appends chunks to its temporary DO SQLite table (`log_chunks(seq INTEGER PRIMARY KEY, offset INT, payload BLOB)`) and broadcasts them immediately to connected Hibernated WebSockets (`?afterSeq=<n>`).
   * If a viewer joins mid-run or reconnects after a laptop sleep, `RunLogDO` streams missing chunks `WHERE seq > afterSeq` in order, then seamlessly transitions to live tailing.
2. **Cold Path (Completed Run):**
   * When the runner signals EOF, `RunLogDO` concatenates chunks into an immutable object in **Cloudflare R2** (`logs/<workspaceId>/<runId>/plan.log`) plus a lightweight line-offset index (`plan.idx`), updates `WorkspaceDO` (`logFinalized = true`, `logBytes = ...`), and clears its DO SQLite chunks (`ctx.storage.deleteAll()`).
   * Subsequent viewers fetch 64–256 KB slices via an RBAC-protected Cloudflare Worker endpoint performing **R2 HTTP Range Requests** (`env.LOGS_R2.get(key, { range: { offset, length } })`), supporting instant jump-to-bottom, search, and 60 FPS scrolling on 50 MB logs via `@tanstack/react-virtual`.

---

## Runner-Up Recommendation & When to Choose It

### Runner-Up: LiveStore (`@livestore/sync-cf`) + Store-per-Workspace + Separate Org Catalog + Log Pipeline
Choose LiveStore **only if**:
1. Your engineering team is **already committed to Effect-TS (Effect 4)** across frontend and backend.
2. You specifically require **rich offline-first workspace editing** (e.g., engineers queuing complex multi-variable drafts or workspace configs on airplanes and reconciling event logs later) inside a single workspace.
3. You are willing to accept **v0.5 beta churn**, ~300–500 KB gzipped SQLite WASM startup overhead, and maintaining a **separate non-LiveStore org dashboard projection** to avoid mounting hundreds of workspace stores per tab.

### Implementation Roadmap (Low-Risk Phased Rollout)
1. **Phase 1 (Foundations):** Ship TanStack Start on Cloudflare Workers (`@cloudflare/vite-plugin`), D1 RBAC schema, `WorkspaceDO` (`tfe.v2` locks + state versions in R2), and `@tanstack/query-db-collection` for initial HTTP reads/writes.
2. **Phase 2 (Real-Time Delta Sync):** Add `OrgHubDO` (WebSocket Hibernation) + `PartySocket` client + custom TanStack DB `sync` adapters for `projects`, `workspaces`, and `runs`. Verify instant CLI-to-UI run updates (<100 ms) and live RBAC revocation tombstones.
3. **Phase 3 (Log Pipeline & Scale):** Add `RunLogDO` hot-path WebSockets + R2 Range Fetch cold path + virtualized ANSI/structured plan diff viewer (`@tanstack/react-virtual`), and switch historical `runs`/`auditLogs` collections to `syncMode: 'on-demand'` with `loadSubset`.

---

## References & Verified Documentation

* **LiveStore Official Docs & Cloudflare Sync:**
  * LiveStore Homepage & Docs: [https://livestore.dev/](https://livestore.dev/) · [https://docs.livestore.dev/](https://docs.livestore.dev/)
  * LiveStore GitHub Repository (`@livestore/sync-cf`, `@livestore/adapter-cloudflare`, `@livestore/adapter-web`, `@livestore/react`, v0.4/v0.5 releases): [https://github.com/livestorejs/livestore](https://github.com/livestorejs/livestore)
* **TanStack DB & TanStack Start:**
  * TanStack DB Documentation (`@tanstack/db`, `@tanstack/react-db`, `@tanstack/query-db-collection`, `@tanstack/cloudflare-durable-objects-db-sqlite-persistence`, `loadSubset`, `syncMode`): [https://tanstack.com/db](https://tanstack.com/db)
  * TanStack DB GitHub Repository (v0.6 SQLite persistence & 1.0 RC releases): [https://github.com/TanStack/db](https://github.com/TanStack/db)
  * TanStack Start on Cloudflare Workers (`@cloudflare/vite-plugin`): [https://tanstack.com/start](https://tanstack.com/start) · [https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/](https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/)
* **Cloudflare Durable Objects, Agents, & Limits:**
  * Durable Objects SQLite Storage, Limits (10 GB/DO, 8 MB row), & Pricing: [https://developers.cloudflare.com/durable-objects/platform/limits/](https://developers.cloudflare.com/durable-objects/platform/limits/) · [https://developers.cloudflare.com/durable-objects/platform/pricing/](https://developers.cloudflare.com/durable-objects/platform/pricing/)
  * WebSocket Hibernation API (`acceptWebSocket` 10-tag limit, `serializeAttachment` 16 KiB limit, 32,768 connections/DO): [https://developers.cloudflare.com/durable-objects/best-practices/websockets/](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
  * Cloudflare Agents SDK (`@cloudflare/agents`) & PartyServer (`partyserver`, `partysocket`): [https://developers.cloudflare.com/agents/](https://developers.cloudflare.com/agents/) · [https://github.com/cloudflare/partykit](https://github.com/cloudflare/partykit)
* **Comparison Alternatives (Postgres-Backed):**
  * Rocicorp Zero (`zero-cache`, Synced Queries, Custom Mutators, Postgres 15+ logical replication): [https://zero.rocicorp.dev/](https://zero.rocicorp.dev/)
  * ElectricSQL (HTTP Shapes, Auth Proxy, `@tanstack/electric-db-collection`, Postgres logical replication): [https://electric-sql.com/](https://electric-sql.com/)

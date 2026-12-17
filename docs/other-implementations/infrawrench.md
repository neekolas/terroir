# Infrawrench (`git.infrawrench.com` / Ombud)

## Overview & Metadata

- **Repository:** [github.com/Infrawrench/Infrawrench](https://github.com/Infrawrench/Infrawrench) (Terraform subsystem documented in [`git/README.md#terraform`](https://github.com/Infrawrench/Infrawrench/blob/main/git/README.md#terraform) and [`git/packages/terraform/NOTES.md`](https://github.com/Infrawrench/Infrawrench/blob/main/git/packages/terraform/NOTES.md))
- **License:** **Business Source License 1.1 (BSL 1.1)** ([`LICENSE`](https://github.com/Infrawrench/Infrawrench/blob/main/LICENSE)) — **explicitly prohibits any Production Use** ("running the Licensed Work in a production environment, providing the functionality of the Licensed Work as a service to third parties, or any commercial use outside of development and testing") without a commercial license until Change Date **2030-05-09** (Apache 2.0 thereafter). Study patterns only; **cannot** be self-hosted or reused in production.
- **Language / Stack:** TypeScript monorepo (`pnpm` + Turborepo, Node 24, Effect `HttpApi` contracts, Vite + React + TanStack Router + Tailwind SPA in `git/packages/web`, Drizzle + PostgreSQL 18 via Hyperdrive in `app/packages/server-core`), plus a **Rust** CI runner (`ci-runner/`, running Linux microVMs / WebAssembly isolates).
- **Cloudflare Primitives Used (`git/packages/worker/wrangler.jsonc`):**
  - **Workers** (`infrawrench-git`, multi-module `no_bundle: true` ESModule upload via `worker/scripts/build.mjs`, pinned `"placement": { "region": "aws:us-east-2" }` next to Neon Postgres, `cpu_ms: 300000`, `observability.redact_query_string: true`)
  - **Durable Objects (SQLite-backed):** `TerraformStateDO` (one per Terraform workspace), `RepoDO` / `RepoShardDO` (Git repositories), `ChatSandboxDO` (AI chat container sandbox)
  - **R2:** `OBJECTS` (`infrawrench-git` — stores Terraform state versions, ephemeral plan pricing inputs, Git packfiles, and secret files) and `CI_TOOLS` (read-only)
  - **Hyperdrive:** `HYPERDRIVE` (connection pool to external Neon PostgreSQL with query caching disabled so RBAC revocations and workspace metadata are never stale)
  - **Queues (x4):** `EVENTS`, `REVIEWS`, `JOBS`, `STATIC` (+ DLQ `infrawrench-git-events-dlq`) — `EVENTS` triggers Terraform PR plan creation after Git pushes
  - **Cloudflare Containers:** Used for `ChatSandboxDO` (`cloudflare/debian-trixie`, `scheduling_policy: "durable_object"`), **not** for Terraform execution (Terraform runs in Infrawrench's external Rust/Linux microVM CI runner!)
  - **Dynamic Workers (`worker_loaders`), Workers Static Assets (`ASSETS`), Rate Limits (`RL_*`), Cron Triggers, Spectrum/TCP `connect` (Git SSH)**
  - **No D1, no Cloudflare Workflows, no Cloudflare Access** (uses WorkOS AuthKit + external Postgres).
- **TFC Compatibility Level:** **None for native `cloud {}` (`tfe.v2`).** Implements Terraform's `http` backend (`/:owner/:repo/terraform/:workspace/state`, `/lock`, `/unlock`) plus custom plan-summary endpoints (`/runs/:runId/plan`) tightly coupled to Infrawrench's Git forge, PostgreSQL database, and CI runner.

---

## Architecture & Best Design Decisions

### Clean Separation of Pure Domain Logic vs Cloudflare Runtime Shell
Infrawrench splits its Terraform subsystem into two cleanly decoupled packages (`git/README.md`, `git/packages/terraform/NOTES.md`):
- **`@infrawrench/git-terraform` (`git/packages/terraform/`):** Zero-dependency pure TypeScript implementing `StateStore` (`src/state/types.ts`), backend semantics (`src/state/backend.ts`), HTTP handler (`src/state/http.ts`), secret-free plan JSON summarizer (`src/plan/summary.ts`), static HCL root discovery & cost estimation (`src/roots/`, `src/estimate/`), and CI pipeline generation (`src/pipeline/generate.ts`). Imports neither `cloudflare:*` nor `node:*`.
- **`@infrawrench/git-worker` (`git/packages/worker/src/terraform/`):** Thin Cloudflare shell (`TerraformStateDO` in `state-do.ts` is just 82 lines!) wiring `WorkspaceStateStore` (`state-store.ts`) to DO SQLite + R2, keeping **Postgres completely out of the Durable Object** (the DO returns the updated head in an internal `x-infrawrench-terraform-head` header, which the front Worker strips before replying and mirrors into Postgres).

### DO-per-Workspace (`TerraformStateDO`) + R2 Immutable Blobs with Lock-Free Upload CAS
`WorkspaceStateStore` (`git/packages/worker/src/terraform/state-store.ts`) is an exemplary blueprint for combining **Durable Object SQLite** (metadata & coordination) with **R2** (large immutable blobs):
- **Storage Split:** One `TerraformStateDO` per workspace (`idFromName(workspaceId)`). DO SQLite holds `meta` (`workspace_id`, `current_version_id`, `lock`) and `versions` (`seq`, `id`, `serial`, `lineage`, `terraform_version`, `resource_count`, `size`, `sha256`, `created_at`, `created_by`, `r2_key`). Raw state bytes live in R2 at immutable keys `terraform/<workspaceId>/<serial>-<versionId>.tfstate` (time-ordered base32 + random ID).
- **Workspace Pinning Guard (`state-store.ts#L122-L140`):** Since Cloudflare DOs do not expose their `idFromName` input, `open(workspaceId)` persists `workspace_id` on first use and throws if ever invoked with a different ID—preventing cross-workspace R2 prefix confusion.
- **Handling `await` Gaps Around R2 Uploads (`state-store.ts#L9-L19`, `L203-L241`):** Because `await bucket.put(key, bytes)` yields the DO event loop, two concurrent writers can interleave. Infrawrench solves this cleanly:
  1. Pre-check `HeadExpectation { versionId, lockId }` before uploading.
  2. Upload bytes to a fresh, unique R2 key (`bucket.put(key, bytes)`).
  3. Commit inside a single synchronous `storage.transactionSync(() => ...)` that re-verifies `HeadExpectation` atomically and updates `versions` + `current_version_id`.
  4. If another write or lock landed during the upload (`!won`), delete the orphaned R2 object (`bucket.delete(key)`) and return `{ ok: false, head }`.
  5. `acquireLock` and `releaseLock` are single synchronous `transactionSync` operations—zero awaits between check and write.

### Strict State Semantics, Serial/Lineage Enforcement & Safe Rollback (`git/packages/terraform/src/state/backend.ts`)
- **Serial, Lineage & Retry Idempotency:**
  - Same `lineage` and strictly higher `serial` → new version.
  - Same `serial` and identical SHA-256 → idempotent `200` (`unchanged`, no duplicate version created on Terraform HTTP retries).
  - Same `serial` with different bytes, lower `serial`, or mismatched `lineage` → `409 Conflict` (even rejecting `terraform state push -force` of stale states!).
  - Verifies `Content-MD5` on every write (`util/md5.ts`, pure JS because WebCrypto omits MD5).
  - Lock checks enforce `?ID=<lock id>`: returns `423 Locked` with holder info when locked by someone else or unlocked write attempted while locked, and `409` if the caller's lock was force-unlocked mid-run (`lock-lost`). Same lock `ID` retried returns `200` (so Terraform doesn't lock itself out on lost network ACKs).
- **Critical Terraform CLI Refusal Invariant (`git/packages/terraform/NOTES.md#L85`, `test/terraform-state.test.ts#L284-L327`):** Refusals, missing workspaces, and missing repositories **always return `401` or `403`, never `404` or `204`**, because Terraform treats `404`/`204` as "workspace has no state yet" and plans to recreate all infrastructure from scratch! Likewise, if a head row exists in DO SQLite but its R2 object is missing, `readState` throws `500` rather than returning empty.
- **Non-Destructive Rollback & `DELETE`:**
  - `restoreVersion()` reads a historical R2 version, refuses if locked, rewrites only `serial` to `max(target.serial, head.serial) + 1`, and commits it as a new immutable version—preserving full audit history.
  - `DELETE` (`purgeState`) only sets `current_version_id = null` while leaving R2 objects intact, making accidental state deletion fully reversible via `restoreVersion`.

### Secret-Free Plan Summaries & Tightly Scoped RBAC / Job Tokens
- **State RBAC (`worker/src/terraform/access.ts`, `git/README.md#L168`):** Treats state files as secret vaults: ordinary repo `write` members get **`403`** on the state backend—only repo `admin` (signed-in or `repo:write` PAT, never deleting/force-unlocking via PAT) or the **live CI run's ephemeral job token** (`IW_GIT_JOB_TOKEN`, HMAC-signed, bound to one `workspace` + `runId`, `read` for plan [can read + lock, cannot write], `write` for apply, 2-hour TTL, dead immediately when the run ends) can access state. Session cookies are **never** accepted on the state backend.
- **Secret-Free Plan Summaries (`plan/summary.ts`, `test/terraform-state.test.ts#L380-L460`):** Because `terraform show -json <plan>` contains secret values in plaintext, the Worker parses the posted plan JSON (capped at 16 MiB), strips all attribute values (keeping only counts, addresses, attribute names, and sensitive/unknown markers), never quotes input in JSON parse error messages (preventing secret leaks in 400 errors!), and drops the raw document. Only non-sensitive scalar pricing inputs are temporarily written to R2 and deleted immediately after single-read consumption.
- **PR Plans & Approval-Gated Applies (`git/packages/terraform/NOTES.md#L28-L41`):**
  - Pushes to branch pages trigger `EVENTS` queue → `rootsTouchedBy()` detects affected roots/local modules → generates an **uncommitted inline CI pipeline** per run (`workspacePipelineYaml`, passing all workspace values via `env:` to prevent shell injection, injecting `infrawrench_backend_override.tf` with `backend "http" {}`).
  - Fork branches are never planned (`skipped`) and re-checked at credential-mint time before lending connected cloud accounts.
  - Applies run on merge (or wait in `awaiting_approval` until a repo admin or org `ci:approve` approves) and **re-plan at the merge commit** rather than reusing the branch's saved binary plan (specifically to avoid storing secret-bearing `.tfplan` files between runs).

---

## Limitations & What to Avoid

1. **Restrictive BSL 1.1 License:** Explicitly forbids all production/commercial use until May 2030.
2. **No Application-Level Encryption on Terraform State in R2 (`worker/src/terraform/state-store.ts#L213`):** Despite encrypting Git secret files under `ENCRYPTION_MASTER_KEY` (`worker/src/repo/do/secrets.ts`), `WorkspaceStateStore.commit()` writes raw plaintext `.tfstate` JSON straight into `env.OBJECTS.put(key, bytes)` (relying only on R2's default SSE). Given that Terraform states hold database passwords and private keys in plaintext, application-level AEAD encryption before R2 storage is essential for our system.
3. **No Native `cloud {}` (`tfe.v2`) Support & Incompatible with `cloud {}` Blocks:** `git/packages/terraform/NOTES.md#L169` explicitly notes that their `infrawrench_backend_override.tf` (`backend "http" {}`) **breaks on configurations containing a `cloud {}` block** because Terraform forbids both `cloud` and `backend` blocks.
4. **Tightly Coupled to a Full Git Forge, External Postgres (Hyperdrive), and Custom Rust microVM CI Runner:** Requires external Neon Postgres (and Hyperdrive with caching off, plus `placement: aws:us-east-2` to mitigate multi-query latency), WorkOS AuthKit, 4 Cloudflare Queues, and a separate Linux microVM CI fleet (`ci-runner/`) — Terraform does **not** run in Cloudflare Containers (only `ChatSandboxDO` uses Cloudflare Containers).
5. **Re-Planning on Apply Breaks "Apply the Exact Approved Plan":** Choosing to re-run `terraform plan` at merge/apply time (to avoid storing encrypted plan files) creates a TOCTOU window where upstream cloud drift between PR approval and apply can silently execute unreviewed changes. For our control plane, storing an encrypted, digest-pinned binary plan in R2 and applying that exact approved plan (with stale-serial rejection) is strictly safer.
6. **No Automated Retention/GC Sweep for State History:** `NOTES.md#L186` notes that removed workspaces' R2 state objects are never swept after 30 days, and no retention policy prunes old state versions.
7. **Unverified `LOCK`/`UNLOCK` Through Cloudflare Edge Proxies:** `NOTES.md#L189` explicitly flags uncertainty over whether Cloudflare's production edge proxies forward WebDAV `LOCK`/`UNLOCK` methods reliably, so their generated backend config forces `POST`/`DELETE` (`lock_method`/`unlock_method`). (Our native `cloud {}` `tfe.v2` API avoids WebDAV methods entirely since TFC uses standard JSON `POST /workspaces/:id/actions/lock`!)

---

## Cloudflare Primitives Breakdown

| Primitive | Binding / Class | Role in Infrawrench Terraform Subsystem | Why Chosen |
| --- | --- | --- | --- |
| **Workers** | `infrawrench-git` (`wrangler.jsonc`, `placement: aws:us-east-2`, `no_bundle: true`) | Auth (`decideStateAuth`), HTTP state routing, plan JSON summarizing, UI API, queue consumers, SSH/Git routing | Edge ingress + multi-module cold-start splitting + co-location with Neon Postgres |
| **Durable Object (SQLite)** | `TERRAFORM_STATE` (`TerraformStateDO`) | One DO per workspace: authoritative lock, `current_version_id`, `versions` catalogue, synchronous CAS commit, restore, force-unlock | Strongly consistent per-workspace serialization without Postgres locks |
| **Durable Object (SQLite)** | `REPO` (`RepoDO`) | One DO per Git repo: walks commit trees once (`terraformFiles`) for root discovery & HCL cost scans | Avoids thousands of RPCs during monorepo discovery |
| **R2** | `OBJECTS` (`infrawrench-git`) | Immutable state blobs (`terraform/<workspaceId>/<serial>-<id>.tfstate`) & one-time plan pricing inputs (`plans/<runId>.json`) | Large blob storage outside DO SQLite limits |
| **Hyperdrive + External Postgres** | `HYPERDRIVE` (query cache OFF) | Workspaces, runs, mirrored state version metadata, linked cloud accounts, permissions, audit logs | Relational queries shared with main Infrawrench app |
| **Queues** | `EVENTS` (+ DLQ) | Post-push event fan-out that detects touched Terraform roots and enqueues plan runs | Decouples Git push latency from CI/Terraform dispatch |
| **Cloudflare Containers** | `CHAT_SANDBOX` (`ChatSandboxDO`) | Used only for interactive AI Chat sandboxes (`cloudflare/debian-trixie`), **not** for Terraform runs | Terraform runs externally on Rust/Linux microVM CI runners |
| **Static Assets / Rate Limits / Crons** | `ASSETS`, `RL_*`, `crons` | SPA hosting, tiered request rate limiting, periodic pruning/sweeps | Forge operational infrastructure |

---

## Integration & E2E Test Suites

Infrawrench uses **Vitest** (`pool: "forks"`, `fileParallelism: false`, `testTimeout: 120_000`) with a clever **three-tier testing pyramid** driving the real `terraform` binary (`1.15.8`) with zero-provider `terraform_data` resources:

1. **Tier 1 — Pure Package Tests (`git/packages/terraform/test/`):**
   - `state-http.test.ts` & `state-terraform.test.ts`: Tests `@infrawrench/git-terraform` against `MemoryStateStore` over a local Node HTTP server (`test/server.ts`) with real `terraform` binary (`init`/`plan`/`apply`/`lock`/`423`/`force-unlock`/`serial`/`lineage`).
   - `plan-summary.test.ts`, `roots.test.ts`, `scan.test.ts`, `pipeline.test.ts`, `match.test.ts`: Unit tests asserting secret redaction, HCL expression step budgets, root detection, and pipeline YAML generation.
2. **Tier 2 — Fast In-Process Worker + SQLite + R2 Shim (`git/packages/worker/test/terraform-state.test.ts`):**
   - Runs `WorkspaceStateStore`, `serveStateCall`, `decideStateAuth`, and the real `terraform` binary in Node against a local SQLite + `MemoryBucket` shim (`test/support/node-platform.ts` + `test/support/terraform-server.ts`).
   - Exhaustively tests: R2 key layout, head mirroring, lock contention (`423`), admin-only force-unlock, `restoreVersion` (serial bump + non-destructive history), `401`/`403` (never `404`) refusal matrix across 9 unauthorized token classes, plan secret stripping + 400 parse-error non-leakage, **concurrent `Promise.all([store.commit(...), store.commit(...)])` verifying CAS winner + orphan R2 object deletion**, and cross-workspace isolation.
3. **Tier 3 — Real `workerd` (`wrangler dev`) + Real `terraform` E2E (`git/packages/worker/test/e2e/terraform.test.ts`, opt-in via `GIT_WORKER_E2E=1`):**
   - `test/e2e/harness.ts` spawns a real `wrangler dev` process (`test/e2e/entry.ts`, replacing only Postgres with an in-memory `Fixture`) with local `TerraformStateDO` SQLite, local R2, and real HMAC-signed job tokens (`signGitJobToken`) on free loopback ports, then runs real `terraform` commands end-to-end.
   - `src/__tests__/db/terraform.test.ts` & `terraform-scan.test.ts` (`vitest.db.config.ts`): Postgres integration tests against a migrated scratch DB.
   - `src/__tests__/import-graph.test.ts`: Verifies the split ESModule Worker bundle (`no_bundle: true`) stays free of forbidden imports and tracks startup compilation footprint.
   - `.infrawrench/ci/no-skips.mjs`: CI guardrail ensuring skipped suites (due to missing `terraform` or `workerd`) fail the CI build rather than silently passing.

---

## Concrete Takeaways for Our Service

1. **Adopt the Exact `TerraformStateDO` + R2 Upload-First CAS Pattern (Plus AEAD Encryption):** Infrawrench's `WorkspaceStateStore` (`state-store.ts`) is the cleanest Cloudflare-native Terraform state architecture of all four projects: one SQLite DO per workspace for locks, serial/lineage checks, and version catalogue; immutable R2 keys (`<workspaceId>/<serial>-<versionId>.tfstate`) written *before* the synchronous SQLite CAS commit with orphan cleanup on conflict. Add streaming AEAD encryption before `bucket.put()` to close Infrawrench's plaintext-in-R2 gap.
2. **Adopt `restoreVersion` (New Serial, Non-Destructive History) & Strict Serial/Lineage/Idempotency Rules:** Make rollback a first-class, lock-checked operation that writes a new immutable state version with `serial = max + 1`, and keep historical R2 objects intact on purge. Support idempotent retries (same serial + same SHA-256 → `200`) while rejecting stale serials or mismatched lineages with `409`.
3. **Never Leak `404`/`204` on Auth Refusals or Missing Blobs, and Never Quote Raw Payloads in Parse Errors:** Strictly return `401`/`403` on unauthorized requests, `500` if a committed R2 object is missing, and fixed error messages when JSON parsing fails so secrets inside malformed state/plan payloads never appear in HTTP errors or logs.
4. **Enforce Strict Separation of Plan vs Apply Ephemeral Run Tokens:** Mint short-lived, workspace- and run-bound tokens that expire immediately when the run ends; grant plan runs read+lock only (never write) and apply runs write scoped solely to that workspace.
5. **Keep Pure Terraform Domain Logic Independent of `cloudflare:*` Bindings:** Separating `StateStore` / `backend.ts` / `plan-summary.ts` into pure TypeScript packages allows instant millisecond unit tests + race-condition tests (`Promise.all` CAS contention) in Node, complemented by real `workerd` + real `terraform` E2E tests (and CI `no-skips` enforcement so binary E2E tests never silently skip!).
6. **Avoid `cloud {}` / `backend "http"` Conflict & Re-Plan-on-Apply TOCTOU:** Because our service targets native `cloud {}` (`tfe.v2`), we avoid WebDAV `LOCK`/`UNLOCK` proxy quirks and `backend_override.tf` conflicts completely, and by storing encrypted binary plans in R2 we can apply the exact approved plan rather than re-planning at apply time.

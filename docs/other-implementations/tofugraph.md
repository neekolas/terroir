# Tofugraph

## Overview & Metadata

- **Repository:** [github.com/tofugraph/tofugraph](https://github.com/tofugraph/tofugraph)
- **License:** MIT ([`LICENSE`](https://github.com/tofugraph/tofugraph/blob/main/LICENSE)) — permissive for internal commercial use, modification, and self-hosting.
- **Language / Stack:** TypeScript end-to-end (`esbuild` bundling for both the Cloudflare Worker `dist/worker.js` and Node.js `>=22.19` CLI `dist/cli.js`; dependencies: `@bufbuild/cel`, `cloudflare` SDK v7, `commander`, `yaml`; zero frontend SPA).
- **Cloudflare Primitives Used:**
  - **Cloudflare Workers** (single Worker entrypoint, `src/index.ts`)
  - **Durable Objects with SQLite storage** (`StateDO`, `TenantDO`, `RootDO` configured via `src/manifest.ts` with `new_sqlite_classes`)
  - **Hibernatable WebSockets** on `TenantDO` for self-hosted runner agents (`ctx.setWebSocketAutoResponse`)
  - **Durable Object Alarms** on `StateDO` (daily transaction expiry & retention pruning) and `TenantDO` (run claim/heartbeat/execution deadline enforcement)
  - **No R2, no D1, no Workflows, no Cloudflare Containers, no KV, no Queues, no Cloudflare Access.** Deliberately engineered to run even on the Workers Free plan with zero extra Cloudflare bindings.
- **TFC Compatibility Level:** **None for native `cloud {}` (`tfe.v2`).** Implements the standard Terraform/OpenTofu `http` backend (`GET`, `POST`, `DELETE`, `LOCK`/`UNLOCK`) plus a custom REST API (`/api/v1/...`) and a wrapper CLI (`tofugraph plan`, `tofugraph apply`, `tofugraph runner`, `tofugraph agent`) for resource-level transactions and GitHub PR automation.
- **Maturity / Status:** Very young (started December 2026, `v0.1.0`), actively iterating on critical operational hardening and state-recovery edge cases across open stacked PRs ([#9](https://github.com/tofugraph/tofugraph/pull/9), [#10](https://github.com/tofugraph/tofugraph/pull/10), [#11](https://github.com/tofugraph/tofugraph/pull/11)).

---

## Architecture & Best Design Decisions

### Three-Tier SQLite Durable Object Topology
Tofugraph splits state cleanly across three SQLite-backed Durable Object classes (`src/manifest.ts`, `docs/architecture.md`), routed by a thin authenticating Worker (`src/index.ts`):
- **`RootDO` (`src/do/root.ts`):** Singleton (`getByName("root")`) storing the tenant directory, global admin keys, GitHub App credentials (private key + webhook secret, optionally encrypted), installation-to-tenant mappings, and single-use setup/install callback tickets.
- **`TenantDO` (`src/do/tenant.ts`, `src/do/orchestrator.ts`):** One DO per tenant. Holds tenant-scoped API keys, agent keys, retention policy defaults, a denormalized state catalog (`catalog` table, updated asynchronously by `StateDO.afterWrite()`), an append-only SQLite `audit` table (`seq AUTOINCREMENT`), and all GitHub PR orchestration state (`pulls`, `runs`, `orch_config`, `deliveries`, `agents`).
- **`StateDO` (`src/do/state.ts`):** One DO per `{tenant}/{state}/{workspace}`. Holds all state revisions (`revisions` + 1 MiB `revision_chunks`), a decomposed resource graph (`instances`, `edges`, `outputs`), the HTTP backend lock (`lock`), and native resource-level transactions (`transactions`, `reservations`, `tx_state`, `tx_plan`).

### Single-Writer Serialization & Concurrency Discipline
Even inside a single Durable Object, `async`/`await` (such as WebCrypto encryption, gzip compression, or reading request bodies) yields turn execution and allows concurrent requests to interleave. Tofugraph explicitly solves this in `StateDO` (`src/do/state.ts#L132`, `L148-L152`) with an in-memory promise-chain mutex (`serialize()`) wrapping mutating operations (`putState`, `deleteState`, transaction commits) and executes all SQLite writes atomically inside `this.ctx.storage.transactionSync(...)`, re-checking locks after async preparation (`putState` calls `checkLock` both before and after `prepare`/`prepareGraph`).

### Resource-Level Transactions & Three-Way Instance Merge
Tofugraph's signature innovation (`docs/transactions.md`, `src/do/state.ts`) eliminates whole-workspace directory locks for parallel runs while still invoking stock `tofu`/`terraform`:
1. The CLI opens a transaction (`base_revision`) and passes `KEY#TXID` as the HTTP backend password.
2. The Worker parses `#TXID` (`src/index.ts#L50-L54`; malformed `#` returns `400` rather than silently falling back to live state!) and sets an internal `x-tg-tx` header.
3. During `plan`, backend reads return `base_revision`, locks succeed virtually, and writes go to `tx_state`.
4. The CLI parses `tofu show -json` to extract changed instance addresses (*intent*) and submits them to `StateDO.setIntent()`. The DO checks both active `reservations` and `instances.last_rev > base_revision` atomically, rejecting overlaps with `409 Conflict` naming the conflicting transaction label (e.g., `acme/infra#12 (network)`).
5. On `commit`, if newer revisions landed since `base_revision`, `StateDO` performs a three-way merge at the resource-instance and root-output level, bumping `serial` above both inputs and failing with `409` (preserving the applied state in `tx_state` for recovery) if a reserved instance was concurrently altered by a direct plain `tofu apply`.

### Incremental Indexing & State Queries
On every write, `StateDO.prepareGraph()` computes SHA-256 fingerprints per instance and output, only encrypting and rewriting SQLite rows whose fingerprints changed (`src/do/state.ts#L357-L452`). Deleted instances are kept as tombstones (`deleted = 1, last_rev = rev`) so conflict detection still works for open transactions. This supports cross-state CEL (`@bufbuild/cel`) queries, blast-radius dependency traversal (`edges`), and revision diffs while keeping Workers Free plan DO row-write counts low.

### Locking, Serial/Lineage Validation & State Recovery (PR #11)
- **Locking (`src/do/state.ts#L304-L338`):** Strictly enforced in `StateDO`'s `lock` table (`id = 1`). Returns `423 Locked` with the holder's JSON lock info on contention, `409` on mismatched unlock ID, and supports empty-body `UNLOCK` for `terraform force-unlock`. Also accepts `PUT`/`POST` as `LOCK` and `DELETE` as `UNLOCK` for custom `lock_method`/`unlock_method`.
- **Serial & Lineage Validation (`docs/http-backend.md`, `src/lib/tfstate.ts`):** Validates version 4 state JSON, presence of `lineage` and `serial`, and uniqueness of resource instances, plus `Content-MD5` verification. Intentionally delegates serial/lineage monotonicity checks to the Terraform/OpenTofu CLI so `state push -force` works (though native commits compute `max(serial) + 1`).
- **Rollback:** No one-click server-side rollback endpoint, though historical revisions are retrievable via `GET /{tenant}/{state}?revision=N` and can be exported/imported via CLI.
- **State Recovery Hardening ([PR #11](https://github.com/tofugraph/tofugraph/pull/11)):** An exceptional real-world blueprint of what goes wrong when an `apply` finishes mutating real cloud resources and the state server refuses the resulting state (e.g., `413 Payload Too Large`, corrupted `Content-MD5`, or connection drop):
  - Server records a refusal marker (`transactions.refused_at`, `write_pending`) *before* reading/draining oversized bodies, and assigns monotonic write tickets (`transactions.writes`, `transactions.state_ticket`) so slow earlier requests cannot overwrite or corrupt newer state writes.
  - CLI uploads `errored.tfstate` to a separate `tx_unsaved` staging table (up to 64 MiB), leaving the transaction open and blocking commit until resolved (`tofugraph tx state ID --unsaved` or `tx abort ID --discard-state`).
  - As a last-resort fallback when even the server is unreachable, the server issues a per-apply AES-256-GCM recovery key when `applying` starts (kept sealed server-side, retrievable by owners/appliers via `GET .../recovery-key`). The CLI writes an encrypted copy bound to the transaction ID into `TOFUGRAPH_RECOVERY_DIR` *before* attempting upload, which the GitHub Actions workflow uploads as artifact `tofugraph-recovery` even on failure/cancellation (`tofugraph tx recover ID FILE`).
  - Working-directory lockfile (`.tofugraph-apply.lock`) prevents concurrent local/agent applies from clobbering `errored.tfstate`.
  - Saved plans are verified by parsing Go's `archive/zip` plan structure, pinning the plan's SHA-256 to the transaction's intent, and refusing plans targeting another server, backend, or workspace.

### Encryption at Rest (`src/lib/crypto.ts`)
Optional AES-256-GCM envelope via `Sealer` keyed by a single deployment-wide 32-byte base64 secret (`TOFUGRAPH_ENCRYPTION_KEY`). Every sealed blob is prefixed with a format byte (`0x00` unsealed, `0x01` + 12-byte random IV + ciphertext). Applied to gzipped revision chunks (`revision_chunks`), decomposed instance attributes (`instances.attrs`), outputs (`outputs.value`), saved plans (`tx_plan`), GitHub App secrets in `RootDO`, and (in PR #11) PR run logs in `TenantDO`. No key rotation or per-tenant/per-workspace DEK envelope exists.

### Auth, Defense-in-Depth RBAC & Audit Logs
- **Key Taxonomy (`src/index.ts`, `src/lib/roles.ts`):** Prefix-routed opaque secrets (`tga_` root/global admin, `tgk_<tenant>_<43chars>` tenant API keys, `tgr_<tenant>_<43chars>` ephemeral run tokens, plus `role: "agent"` keys scoped to repo globs). Stored strictly as SHA-256 hashes; root key checked with constant-time `timingSafeEqual`. Long-lived key lookups are cached 60s in Worker isolate memory; ephemeral `tgr_` run tokens are *never* cached.
- **Role Hierarchy:** Four ordered roles (`viewer` < `planner` < `applier` < `admin`) mapped to four permissions (`read`, `plan`, `apply`, `admin`), optionally restricted by state-name globs (`states`).
- **Defense-in-Depth Header & Route Verification (`src/index.ts#L194-L200`, `src/do/state.ts#L177-L212`):** Path segments are strictly validated against `[A-Za-z0-9._-]` (refusing encoded traversal). The Worker strips client headers and injects internal `x-tg-ref`, `x-tg-actor`, `x-tg-role`, `x-tg-tx` headers; `StateDO` independently re-checks `x-tg-role` against the exact same shared route table (`src/lib/access.ts`) before executing any operation.
- **Audit Log:** Append-only `audit` table inside `TenantDO` (`seq`, `time`, `actor`, `action`, `target`, `detail`).

### PR Orchestration & Execution (`docs/pull-requests.md`, `src/do/orchestrator.ts`)
The Worker never executes Terraform/OpenTofu itself. Instead, `TenantDO` processes GitHub webhooks (`HMAC-SHA256` verified, deduplicated via `deliveries` table) and dispatches runs to two pluggable executors running the same `tofugraph runner` command:
1. **GitHub Actions (default):** Always dispatches `.github/workflows/tofugraph.yml` from the repository's *default branch* (preventing PRs from modifying runner logic or switching executors). Runners authenticate via GitHub Actions OIDC JWT (`id-token: write`, verifying signature, issuer, repo, and workflow file) to claim a run once and receive a scoped `tgr_` run token.
2. **Self-Hosted Agents (`runner: agent`):** Long-lived `tofugraph agent` daemon holds a **hibernatable WebSocket** to `TenantDO` (zero idle DO duration charges; `ping`/`pong` handled by `setWebSocketAutoResponse`) plus 1-minute fallback polling. Supports `--run-as USER` process-group isolation on Linux/Unix, concurrency slots, and graceful draining on `SIGTERM`.

---

## Limitations & What to Avoid

1. **No Native `cloud {}` / `tfe.v2` Protocol:** Users must use `backend "http"` (which does not support native `terraform workspace` commands — each workspace needs a different URL) and wrap commands in the `tofugraph` CLI for transactions/orchestration. No native CLI streaming logs, no `terraform login`, no variable sets, no private module/provider registry.
2. **Storing State Blobs & Plan Files Inside DO SQLite Hits Hard Memory/Row Limits:** Because Tofugraph avoids R2 to stay single-product/Free-plan-compatible, it had to chunk revisions and plans into 1 MiB SQLite BLOBs. PR #11 proves the operational cost of this choice: holding 32 MiB states + 64 MiB plans in memory during a three-way commit merge exceeded the **128 MB Durable Object memory ceiling**, forcing them to drop `TOFUGRAPH_MAX_STATE_BYTES` from 32 MiB down to **8 MiB** and cap individual resource/output rows at **7.5 MiB**. **Takeaway:** Always put raw state blobs and plan binaries in **R2**, not DO SQLite!
3. **Single Static Encryption Key, No Key Rotation or Per-Workspace DEKs:** Losing `TOFUGRAPH_ENCRYPTION_KEY` permanently destroys access to all states, and rotating it requires migrating every DO SQLite database. Moreover, PR #11 explicitly notes SQLite free pages and Cloudflare's 30-day DO SQLite point-in-time recovery can retain unencrypted plaintext if encryption is turned on retroactively.
4. **No Built-In Web UI or SSO / Cloudflare Access Integration:** Pure CLI + HTTP API + GitHub PR comments; authentication is solely static API keys (no OIDC/SAML user login or Cloudflare Access JWT verification).
5. **External Execution Only (No Cloudflare Containers / Sandbox Isolation):** Relies on GitHub Actions or customer-managed hosts (`tofugraph agent`). As `docs/pull-requests.md` itself candidly warns, `--run-as` on a shared agent host does *not* isolate concurrent/sequential untrusted PR plans from each other if a process escapes its process group.
6. **Client-Trusted Serial/Lineage on Raw HTTP Backend Writes:** Leaving serial/lineage monotonicity checks entirely to the client is risky for an organization-grade control plane where direct API calls or buggy automation could push stale state without `-force`.
7. **Regex Glob ReDoS Pitfall (Fixed in PR #11):** Earlier versions compiled user-supplied globs into JS `RegExp`, causing multi-minute catastrophic backtracking on repeated `*` patterns inside Workers. Linear-time non-regex glob matching (`src/lib/glob.ts`) with length/wildcard caps is mandatory.
8. **Custom Cloudflare API Uploader vs Wrangler:** `src/cli/deploy.ts` uploads the Worker directly via the Cloudflare SDK multipart API; as PR #11 revealed, this accidentally wiped dashboard-configured plain-text environment variables until fixed.

---

## Cloudflare Primitives Breakdown

| Primitive | Role in Tofugraph | Exact Code Location | Why Chosen |
| --- | --- | --- | --- |
| **Workers** | Auth, API key caching (60s), path validation, HTTP backend & `/api/v1` routing, GitHub webhook/OAuth entry, cross-state CEL fan-out | `src/index.ts`, `src/github.ts` | Stateless edge ingress, fast request routing and fan-out |
| **Durable Object (SQLite): `StateDO`** | Per-`tenant/state/workspace` strongly consistent state store, 1 MiB chunked revision blobs, resource graph index, lock, transactions, reservations, plan files | `src/do/state.ts` | Single-threaded synchronous SQLite transactions eliminate external lock/DB coordination |
| **Durable Object (SQLite): `TenantDO`** | Per-tenant API keys, audit log, state catalog, retention config, GitHub PR state machine, run queue, hibernatable WebSocket hub for agents | `src/do/tenant.ts`, `src/do/orchestrator.ts` | Tenant-isolated metadata + zero-cost idle WebSockets (`setWebSocketAutoResponse`) |
| **Durable Object (SQLite): `RootDO`** | Global singleton for tenant registry, root admin keys, GitHub App credentials & installation map | `src/do/root.ts` | Low-traffic global control plane without needing D1 |
| **DO Alarms** | Daily expiry/retention pruning (`StateDO`); run claim, heartbeat & 6h execution timeouts (`TenantDO`) | `src/do/state.ts`, `src/do/orchestrator.ts` | Serverless scheduled cleanup and watchdog timers |
| **R2 / D1 / Containers / Workflows / Access** | **Not used** | N/A | Deliberately omitted to minimize setup and stay within Workers Free plan |

---

## Integration & E2E Test Suites

Tofugraph has one of the cleanest, most rigorous local Cloudflare Workers + real Terraform/OpenTofu test harnesses among open-source implementations:

- **Framework & Config:** Vitest (`vitest.config.ts`, `vitest@^5.1.2`) + `miniflare@^5.20261208.1` (`convertV4MiniflareOptions` booting `workerd` directly against the esbuild-compiled `dist/worker.js` with `useSQLite: true` on all three DO bindings). Notably, it does **not** use `@cloudflare/vitest-pool-workers`; instead, it drives `Miniflare` programmatically in Node so Vitest tests can spawn real `tofu`, `terraform`, and CLI child processes against a live local HTTP URL (`http://127.0.0.1:<ephemeral-port>`).
- **Single Source of Truth (`src/manifest.ts` + `test/server.ts` + `test/global-setup.ts`):** `test/global-setup.ts` builds `dist/worker.js` and `dist/cli.js` once before parallel test files run; `test/server.ts` starts an in-memory `Miniflare` instance reading `COMPATIBILITY_DATE`, `COMPATIBILITY_FLAGS`, and `DURABLE_OBJECTS` directly from `src/manifest.ts` so test topology never drifts from production deployment.
- **Exact Test Files (on `main`):**
  - `test/e2e.test.ts`: Spawns real `tofu` and `terraform` binaries (auto-discovered via `TOFU_BIN`/`TERRAFORM_BIN` or `PATH`, skipped if absent) using `terraform_data` resources (zero cloud credentials needed!) to verify full `init`/`plan`/`apply`/`destroy`, workspace isolation, `LOCK`/`423`/`force-unlock`, RBAC enforcement (`viewer`/`planner`/`applier`), parallel non-overlapping transactions + conflicting reservation rejection, direct-write conflict detection, CEL queries, sensitive output masking, multi-tenant isolation, and retention pruning.
  - `test/pulls.test.ts` + `test/harness.ts` + `test/fakegithub.ts`: Full PR orchestration E2E using an in-process fake GitHub HTTP/OIDC/webhook server (`FakeGitHub`) that intercepts workflow dispatches and runs `tofugraph runner` with real `tofu`/`terraform` against `workerd`. Tests GitHub App manifest flow, webhook signature rejection, parallel PR plans/applies, reviewer write-permission checks, commit-pinned approvals, and fork rejection.
  - `test/agent.test.ts` & `test/agent-idle.test.ts`: Tests self-hosted agent WebSocket push, concurrency slots (`slowTf` wrapper script), claim timeouts, key revocation closing active WebSockets, broken workdirs, non-zero runner exits, and fallback polling.
  - `test/access.test.ts`: Security tests for encoded path segments, role checks, and header injection defenses.
  - `test/unit/*.test.ts`: Fast unit tests (`access`, `cli`, `orch`, `retention`, `search`, `tfstate`).
- **Additional Hardening Tests in [PR #11](https://github.com/tofugraph/tofugraph/pull/11) (393 passing total):**
  - `test/hardening.test.ts` (1,011 lines): Refused state writes, Content-MD5 mismatches, out-of-order slow writes, proxy-induced upload failures verifying AES-256-GCM encrypted recovery artifacts + `tx recover`, oversized UTF-8 rows, and backend spoofing attempts.
  - `test/output-at-rest.test.ts`: Inspects the actual DO SQLite file on disk to prove run outputs are encrypted at rest.
  - `test/unit/planfile.test.ts`: Differential fuzzing against Go's `archive/zip` across 2,709 variants of a real plan file.
  - `test/unit-do/*.test.ts`: Direct DO unit tests over an in-memory SQLite shim (`test/unit-do/statedb.ts`).

---

## Concrete Takeaways for Our Service

1. **Adopt `StateDO` (one SQLite DO per workspace) for Coordination, NOT Blob Storage:** Use DO SQLite for strongly consistent workspace locks, run queues, metadata, revision index, and serial/lineage state—using Tofugraph's `serialize()` promise-queue mutex + `transactionSync()` pattern so `await` calls never interleave mutations. Store actual encrypted state JSON and saved plan binaries in **R2** (avoiding Tofugraph's 8 MiB DO memory wall).
2. **Adopt PR #11's Refused-State Recovery & Monotonic Write-Ticket Design:** Never allow a failed state upload after `terraform apply` to silently lose state or allow an older retried write to clobber a newer one. Implement write tickets, server-side staging of rejected/errored state, and encrypted fallback recovery artifacts for remote container runs.
3. **Verify Saved Plans & Pin Plan Digests to Runs:** Before executing `terraform apply <plan>`, verify the plan SHA-256 matches the approved plan run and cannot redirect backend URLs or target a different workspace.
4. **Enforce Defense-in-Depth RBAC Inside the DO:** Mirror Tofugraph's shared route-permission table (`src/lib/access.ts`), strip untrusted client headers at the Worker edge, and re-verify the caller's resolved role/workspace permission inside the Workspace DO itself.
5. **Never Compile User Globs to JS `RegExp`:** Implement linear-time glob matching with strict length/wildcard bounds for workspace/repo/path matching.
6. **Reuse Tofugraph's Real-Binary + `Miniflare` E2E Test Architecture:** Running `Miniflare` against the compiled Worker on an ephemeral `127.0.0.1` port and driving stock `terraform`/`tofu` binaries with zero-provider `terraform_data` resources (plus a `FakeGitHub` server for VCS webhooks/OIDC) is a battle-tested pattern we can directly adapt to test our native `cloud {}` (`tfe.v2`) protocol end-to-end.

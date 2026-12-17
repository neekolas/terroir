# Takosumi

## Overview & Metadata

- **Repository:** [github.com/takos-inc/takosumi](https://github.com/takos-inc/takosumi) (by TAKOS Inc.)
- **License:** **AGPL-3.0-only** ([`LICENSE`](https://github.com/takos-inc/takosumi/blob/main/LICENSE)) — strong network copyleft; if modified and exposed to external users over a network, source distribution obligations apply (safe for strictly internal-only single-org use only if no external network users access modified builds, though legal review is typically needed for AGPL).
- **Language / Stack:** TypeScript end-to-end running on **Bun** (for local dev, CLI, tests, and container entrypoint) and **Cloudflare Workers** (`hono`, `drizzle-orm`, `@cloudflare/containers@^0.3.6`, `age-encryption`, `@cfworker/json-schema`); **SolidJS** web dashboard (`dashboard/`); supports dual deployment substrates: Cloudflare Workers + Containers (`deploy/platform/`) or Bun + PostgreSQL (`deploy/node-postgres/`).
- **Cloudflare Primitives Used (`deploy/platform/wrangler.toml`):**
  - **Workers** (single unified entrypoint `deploy/platform/entry-worker.ts` serving Accounts/OIDC, deploy-control API, and SPA fallback)
  - **Workers Static Assets (`ASSETS`)** (`not_found_handling = "single-page-application"`, `run_worker_first = true`)
  - **D1** (two databases: `TAKOSUMI_ACCOUNTS_DB` for sessions/OIDC/PATs and `TAKOSUMI_CONTROL_DB` for Capsules, Runs, StateVersions, Outputs, Audit)
  - **R2** (four buckets: `R2_ARTIFACTS` for plans/lockfiles, `R2_SOURCE` for deterministic `source.tar.zst` snapshots, `R2_STATE` for encrypted `.tfstate.enc` + `current.json`, `R2_BACKUPS` for sealed backup bundles)
  - **Durable Objects (SQLite-backed):** `CoordinationObject` (`COORDINATION`), `OpenTofuRunOwnerObject` (`RUN_OWNER`), and `OpenTofuRunnerObject` (`RUNNER`)
  - **Cloudflare Containers** bound to `OpenTofuRunnerObject` (`instance_type = { vcpu = 2, memory_mib = 6144, disk_mb = 10240 }`, `max_instances = 10`)
  - **Cron Triggers** (`["5 * * * *", "15 3 * * *"]` for hourly `source_sync` polling and daily orphan cleanup)
  - **Workers Rate Limiting** (`HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER`, `HOSTED_OIDC_LOGIN_IP_RATE_LIMITER` — optional/hosted)
  - **Version Metadata & Observability** (`[version_metadata]`, `[observability]`)
  - **No Cloudflare Queues, no Cloudflare Workflows, no Cloudflare Access.**
- **TFC Compatibility Level:** **None.** Uses a bespoke Capsule/Source/Run control-plane REST API, custom CLI (`cli/`), and SolidJS dashboard. It does not implement `tfe.v2` (`cloud {}`) or even a standard Terraform `http` state backend.

---

## Architecture & Best Design Decisions

### Three-Durable-Object Orchestration + Cloudflare Containers Pattern
Takosumi is the most battle-hardened open-source reference for running OpenTofu inside **Cloudflare Containers** with real at-most-once mutation semantics (`deploy/platform/wrangler.toml`, `worker/src/container_runner.ts`, `worker/src/durable/`):
- **`CoordinationObject` (`worker/src/durable/CoordinationObject.ts`):** Handles distributed mutual exclusion leases (`acquireLease`, `renewLease`, `releaseLease`, plus joinable reference-counted leases) per Capsule/scope so concurrent runs cannot mutate the same infrastructure simultaneously.
- **`OpenTofuRunOwnerObject` (`worker/src/durable/OpenTofuRunOwnerObject.ts`):** One DO per Run (`RUN_OWNER`). Rather than using Cloudflare Queues + DLQs, run creation schedules directly onto `RUN_OWNER`, whose DO alarm owns dispatch, retry/poll schedules (`PollSchedule` / `RetrySchedule` with jitter), heartbeat staleness re-entry, and terminal failure recording (failing closed if binding is absent).
- **`OpenTofuRunnerObject` (`worker/src/durable/OpenTofuRunnerObject.ts`, 9,273 lines):** Container-backed DO (`@cloudflare/containers`) addressed by run ID (`idFromName(runId)` — or by state scope for `restore` so concurrent restores rendezvous on a monotonic fence). Acts as a **trusted security relay** between R2/secrets and the untrusted container:
  - The container **never** receives R2 credentials. Instead, `OpenTofuRunnerObject` fetches and decrypts state/plans/source archives from R2, streams/passes them to the Bun HTTP server inside the container (`runner/entrypoint.ts` on port `8080`), validates and encrypts resulting state/plan/output bytes on return, and writes them to R2 with retry (`R2_PUT_RETRY_ATTEMPTS = 8`).
  - Explicit per-run container lifecycle: `TAKOSUMI_RUNNER_KEEPALIVE_SECONDS = "0"`, and every completed non-indeterminate run explicitly destroys its container so no cross-run tenant state lingers.
  - **Mid-run credential & private-file refresh:** Supports `PUT /runs/:id/credentials` and `PUT /runs/:id/private-run-files` capability-checked endpoints so short-lived cloud credentials can be rotated during long runs without exposing refresh tokens to OpenTofu.

### Container Hardening & Provider Mirror (`runner/Dockerfile`, `docs/operations/runner-sandbox-security.md`)
- **Non-root execution:** Runs as unprivileged `USER bun`; `/app` and the provider mirror are root-owned and read-only, while only `/tmp/takosumi-runs`, `/tmp/takosumi-provider-cache`, `/tmp/takosumi-source-build-cache`, and `/workspace` are writable (`0700`).
- **Pre-baked Provider Filesystem Mirror:** Runs `tofu providers mirror /opt/opentofu/provider-mirror` at Docker build time (`runner/mirror-providers.tf` + `runner/tofu.rc`) with SHA-256-verified OpenTofu and Node binaries, dramatically cutting cold-start `tofu init` latency inside Cloudflare Containers.
- **Strict Subprocess & Git/SSH Isolation:** Ignores ambient Git config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`), rejects HTTP redirects, pins DNS via Git `http.curloptResolve` (preventing SSRF/DNS-rebinding during `source_sync`), isolates each command phase into a fresh private `HOME`, and uses a Linux child subreaper to prove descendant process drain before sensitive provider phases execute.
- **Worker Relay Memory Caps (`docs/operations/runner-sandbox-security.md`):** Enforces hard non-raisable maxima with bounded stream readers (never trusting `Content-Length`) so a malformed container response cannot OOM the Worker/DO isolate: 50 MiB source archive, 16 MiB state, 24 MiB binary plan, 2 MiB plan JSON, 4 MiB raw outputs, 6 MiB container JSON response (`413 artifact_size_limit_exceeded`).

### State Versioning, Locking, Serial/Lineage & Recovery
- **Immutable Numbered R2 State Objects:** Stored under `workspaces/{ws}/capsules/{cap}/environments/{env}/state-versions/{0000000N}.tfstate.enc` plus a `current.json` pointer, with plaintext SHA-256 content digest in R2 custom metadata (`takosumi-content-digest`, `takosumi-generation`, `takosumi-run-id`).
- **Saved-Plan Stale Fence (`core/shared/open-tofu-state-metadata.ts`):** Parses only `lineage` and `serial` (explicitly never logging state JSON in error messages!) and enforces `assertSavedPlanMatchesState()` before `apply`, mirroring OpenTofu's `backend_local` check so stale plans are rejected before touching cloud APIs.
- **Committed Apply Receipt & Adoption (`worker/src/container_runner.ts#L450-L514`):** `OpenTofuRunnerObject` records durable mutation phase receipts (`preparing` → `dispatched` → `completed` / `indeterminate` / `orphaned`). On `RunOwner` retry/takeover, `committedApplyReceiptProbe` inspects the runner DO via RPC (`inspectMutationAuthority` / `adoptDeterminedMutation`) so an apply that actually succeeded or persisted partial state before a caller disconnect is **adopted rather than re-executed** (strict at-most-once mutation).
- **Restore & Rollback:** Restoring an earlier state version goes through a fenced `restore` runner action on a state-scoped DO (rejecting lease-lost predecessors) and produces a reviewable plan before applying. Failed initial creates have a separate offline two-step stage/commit recovery procedure (`docs/operations/local-state-recovery.md` and `worker/src/private-state-recovery*.ts`).

### Encryption at Rest (`worker/src/state_crypto.ts`)
`StateArtifactCrypto` implements byte-native AES-256-GCM (`aes-gcm-bytes-v2`: 5-byte magic `TKSA\x02` || 12-byte random IV || ciphertext+tag, with AAD `takos.cloud:global`). Key is derived from `TAKOSUMI_SECRET_STORE_PASSPHRASE` (with optional partition overrides) and **fails closed** in `production`/`staging` if missing or weak. Verifies both the AES-GCM auth tag and the stored plaintext SHA-256 digest on every read, and supports zero-copy legacy v1 base64-wrapped decryption without re-introducing memory spikes.

### Auth, RBAC, Audit & VCS
- **Auth:** Built-in OIDC Identity Provider (`accounts/`) using ES256 JWK signing (with previous public JWKS rotation overlap), upstream OAuth/SSO providers (`TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS`), passkeys, PATs, and short-lived run-scoped tokens (`takrun_`) + route-scoped run-credential tokens (`TAKOSUMI_RUN_CREDENTIAL_TOKEN_SECRET`).
- **Approvals & RBAC:** Workspace/project/app authorization (`core/domains/app-authorization/`, `core/domains/workspaces/`); destructive plans (deletes, replaces, imports) require explicit approval before apply.
- **Audit Logs:** Dedicated `core/domains/audit/` and `core/domains/audit-replication/` domains recording run lifecycle, approvals, and state version transitions.
- **PR Runs / Git Integration:** Uses repository webhooks + hourly cron `source_sync` to pin immutable Git commits into `R2_SOURCE` (`source.tar.zst`) with optional `.well-known/takosumi.json` annotations. Does **not** implement GitHub PR plan/apply comment workflows like Atlantis/TFC/Tofugraph.

---

## Limitations & What to Avoid

1. **Broken Self-Hosted Apply & Destroy (Release Digest Gate):** Explicitly documented in [`docs/self-host/cloudflare.md#about-apply-and-destroy`](https://github.com/takos-inc/takosumi/blob/main/docs/self-host/cloudflare.md#about-apply-and-destroy): a self-hosted Cloudflare deployment can run `plan`, **but `apply` and `destroy` fail closed with `execution_evidence_authority_unavailable`** because they require three signed release artifact digests (`TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST`, `TAKOSUMI_RUNNER_ARTIFACT_DIGEST`, `TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST`) produced only by TAKOS Inc.'s private release tool. There is no documented OSS self-host procedure for generating them.
2. **DO Alarm 15-Minute Wall-Time Ceiling (`worker/src/durable/OpenTofuRunOwnerObject.ts#L109-L135`):** Because `OpenTofuRunOwnerObject` awaits the entire container dispatch inside a single DO `alarm()`, every run is hard-capped at `15 min - 2 min reserve = 13 minutes`! Worse, as [`docs/internal/runner-mutation-detachment-design.md`](https://github.com/takos-inc/takosumi/blob/main/docs/internal/runner-mutation-detachment-design.md) candidly admits, if the caller request aborts (isolate restart or lease renewal drop), Cloudflare propagates `request.signal` abort (`enable_request_signal`) into the runner DO, SIGKILLs `tofu`, wipes the ephemeral container disk, and leaves the apply `runner_mutation_indeterminate` with lost partial state. **Their own Phase 2 design memo recommends moving long run orchestration out of DO alarms into Cloudflare Workflows.**
3. **No TFC `cloud {}` Compatibility & High Architectural Complexity:** 9,273-line `OpenTofuRunnerObject.ts`, dual D1 + Postgres schema mirrors, custom OIDC IdP, 12+ required secrets, and custom 4-step D1 migration CLI with commit/digest checks (`takosumi accounts migrate-d1`). Far heavier than needed for a single-organization internal tool (especially when Cloudflare Access already provides SSO).
4. **D1 vs DO Split Coordination Overhead:** Putting the authoritative run/state ledger in D1 (`TAKOSUMI_CONTROL_DB`) while leases live in `CoordinationObject`, run timers live in `RUN_OWNER`, and execution receipts live in `RUNNER` creates a four-way distributed state machine requiring lease heartbeats, stale re-entry alarms, CAS sweep cursors, and adoption probes to keep D1 and DOs consistent.
5. **AGPL-3.0-only License:** Restricts reusing code directly in proprietary or externally accessible SaaS deployments without copyleft compliance.
6. **Container-Derived DO Breaks Miniflare Direct Binding:** As documented in `worker/src/durable/OpenTofuRunnerObject.ts#L5363-L5369`, binding a class inheriting from `@cloudflare/containers` `Container` directly in Miniflare fails local execution — requiring a separate `LocalSubstrateOpenTofuRunnerProxyObject` wrapper extending `DurableObject` for local `workerd` testing.

---

## Cloudflare Primitives Breakdown

| Primitive | Binding / Class | Exact Role | Why Chosen |
| --- | --- | --- | --- |
| **Worker** | `deploy/platform/entry-worker.ts` | Unified HTTP router for Accounts/OIDC, deploy-control API, webhooks, cron `scheduled()` | Single deployable edge plane |
| **Static Assets** | `ASSETS` | Serves compiled SolidJS dashboard SPA (`run_worker_first = true`) | Co-located UI without separate Pages project |
| **D1 (x2)** | `TAKOSUMI_ACCOUNTS_DB`, `TAKOSUMI_CONTROL_DB` | Accounts/OIDC/PATs + relational Run/StateVersion/Output/Capsule ledger | SQL queries across workspaces/capsules/runs |
| **R2 (x4)** | `R2_ARTIFACTS`, `R2_SOURCE`, `R2_STATE`, `R2_BACKUPS` | Encrypted binary plans, deterministic `tar.zst` source snapshots, encrypted `.tfstate.enc` + `current.json`, sealed backups | Large binary/blob storage outside Worker/DO memory limits |
| **Durable Object (SQLite)** | `COORDINATION` (`CoordinationObject`) | Distributed Capsule leases & joinable lease refs | Strongly consistent mutual exclusion across edge PoPs |
| **Durable Object (SQLite)** | `RUN_OWNER` (`OpenTofuRunOwnerObject`) | Per-run execution state machine, retries, poll/backoff alarms | Replaces Cloudflare Queues with durable per-run ownership |
| **Durable Object + Container** | `RUNNER` (`OpenTofuRunnerObject`, 2 vCPU / 6 GiB RAM / 10 GB disk, max 10) | Security relay (R2/crypto/redaction/receipts) + ephemeral Bun/OpenTofu container sandbox (`runner/Dockerfile`) | Runs real `tofu` binary + providers isolated from Worker isolate and R2 creds |
| **Cron Triggers** | `["5 * * * *", "15 3 * * *"]` | Hourly `source_sync` polling + daily orphan retirement | Fallback when Git webhooks are absent |
| **Cloudflare Workflows / Access** | **Not used** | (Workflows noted as Phase 2 target for long runs) | Built custom OIDC IdP & DO-alarm orchestration instead |

---

## Integration & E2E Test Suites

Takosumi has a massive, multi-layered test suite powered by **Bun test** (`bun test --isolate`) + **Miniflare v4** (`miniflare@4.20260710.0`) + **Playwright** + **Docker**:

- **Portable Gate & Orchestration:** `package.json` (`bun run check` → `scripts/check-portable-gate.ts`) and `scripts/run-portable-tests.ts` (sets `CLOUDFLARE_CF_FETCH_ENABLED=false` so Miniflare doesn't make network requests on startup; supports sharding and per-file timing diagnostics).
- **Worker & DO Unit/Contract Tests (`tests/worker/src/`, 60+ files):**
  - `tests/worker/src/runner_state_r2_test.ts` (3,490 lines): Exercises `OpenTofuRunnerObject` with an in-memory `FakeR2Bucket` and injected `ContainerRequestFetcher` to verify AES-GCM v2 encryption/decryption, generation pointers, stale saved-plan rejection, and failure handling.
  - `tests/worker/src/committed_apply_recovery_test.ts`, `committed_destroy_recovery_test.ts`, `container_runner_adoption_test.ts`, `container_runner_deadline_test.ts`, `container_runner_redaction_test.ts`: Test exact at-most-once mutation receipt adoption, deadline exhaustion, and secret redaction.
  - `tests/worker/src/state_crypto_test.ts`, `runner_artifact_limits_test.ts`: Test byte-native AES-GCM v2, legacy fallback, and bounded stream truncation (`413`).
- **Native `workerd` / Miniflare D1 & DO Tests:**
  - `tests/worker/src/sweep_cursor_native_d1_test.ts`, `d1_private_run_file_repository_native_test.ts`, `stored_object_owner_native_test.ts`: Spin up real `Miniflare` instances with `d1Persist`, inject controllable race barriers between `getD1Database()` statements to force real SQLite CAS contention, and even **dispose and restart `workerd`** mid-test to prove crash durability!
  - `tests/core/domains/deploy-control/capsule_execution_authority_test.ts` and `tests/runner/compatibility_check_test.ts` (`bun run test:workerd`): Dedicated `workerd` Miniflare integration tests.
- **Container & Live OpenTofu Proofs:**
  - `tests/proofs/live-opentofu-plan-apply.ts` (`bun run opentofu:live-local-proof`) & `tests/proofs/opentofu-output-proof.ts`: Drive a real local `tofu` binary (`local_file` provider) through `OpenTofuController` for full `plan` → `apply` → `output` → `destroy` verification.
  - `scripts/prove-runner-docker.sh` + `scripts/prove-runner-docker-payload.ts`: Build and exercise the real `runner/Dockerfile` container image over HTTP.
  - `deploy/local-substrate/compose.runner-preparation-v2.yml` & `wrappers/Dockerfile.miniflare`: Docker Compose local substrate combining Miniflare (`LocalSubstrateOpenTofuRunnerProxyObject`) + real runner container + Playwright dashboard E2E (`scripts/run-dashboard-browser-e2e.ts`).

---

## Concrete Takeaways for Our Service

1. **Use Cloudflare Workflows — NOT a DO Alarm — to Orchestrate Long Container Runs:** Takosumi's own `OpenTofuRunOwnerObject` + `runner-mutation-detachment-design.md` proves that awaiting `tofu apply` inside a DO `alarm()` hits Cloudflare's 15-minute alarm wall and causes catastrophic `request.signal` SIGKILLs on isolate reset. Driving our `RunnerAdapter` from a **Cloudflare Workflow** decouples long-running Terraform applies from single-invocation limits and enables durable step-by-step resumption.
2. **Keep R2 Credentials Out of the Container (Trusted DO Relay Pattern):** Never pass R2 keys or master encryption secrets into the Terraform container. Let the Worker/DO decrypt state/plans from R2 and pass them to the container (or issue narrowly scoped, single-use TFC upload/download presigned/proxy URLs scoped to one run token), then validate, re-encrypt, and persist back to R2 outside the untrusted container.
3. **Bake a Provider Filesystem Mirror & Run Non-Root in the Container Image:** Follow `runner/Dockerfile` — pin exact Terraform/OpenTofu binary SHA-256s, run `terraform providers mirror` / `tofu providers mirror` for common org providers (e.g., AWS/Cloudflare/GCP) into a read-only root-owned directory, execute as an unprivileged user, and explicitly destroy each container after a run (`keepalive = 0`) so zero cross-run state leaks.
4. **Implement At-Most-Once Mutation Receipts & Stale-Plan Serial/Lineage Checks:** Borrow Takosumi's `assertSavedPlanMatchesState` (`core/shared/open-tofu-state-metadata.ts`) and `inspectMutationAuthority` / `adoptDeterminedMutation` pattern so a retried Workflow/DO step adopts an already-completed or partial-state apply instead of double-applying cloud resources.
5. **Enforce Bounded Streaming Readers on Every Container & R2 Transfer:** Never trust `Content-Length` from a container or client; enforce hard byte caps with streaming counters so a runaway plan or state file cannot OOM a 128 MB Worker/DO isolate.
6. **Abstract the Container Binding Behind a Proxy-Friendly Interface for Local Miniflare Testing:** Because Miniflare cannot bind `@cloudflare/containers` `Container` subclasses directly, design our `RunnerAdapter` interface cleanly so production binds Cloudflare Containers while local `workerd` tests swap in a `LocalDockerRunner` / HTTP proxy DO — matching our abstracted runner interface goal from day one.
7. **Keep Encryption Byte-Native AES-GCM (`StateArtifactCrypto` v2) & Fail Closed:** Encrypt raw binary/UTF-8 bytes directly (avoiding base64 memory bloat), include a version magic header + AAD + plaintext SHA-256 digest verification, and refuse to boot in production if encryption keys are missing.

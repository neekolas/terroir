# Reference Implementations & Compatibility Research Synthesis

*Compiled December 16, 2026*

This directory contains deep architectural analyses of nine existing Terraform Cloud / remote state implementations, plus a catalogue of official HashiCorp and community integration test suites that we will use to drive and verify API compatibility for our single-organization, Cloudflare-native Terraform Cloud alternative.

Companion platform research lives in [`docs/research/`](../research/):
- **[Cloudflare Platform Primitives (Late 2026)](../research/cloudflare-primitives.md)** — `cf` CLI & `cloudflare.config.ts`, Workers Federated Credentials / OIDC Tokens vs. TFC Workload Identity, Workflows, Containers, Secrets Store (65 KB size limit, 100-secret account quota), Cloudflare Access + `terraform login`, and D1/DO/R2 topology.
- **[Frontend Local-First Sync Engines](../research/frontend-sync-engines.md)** — Deep comparison of TanStack DB, LiveStore, Zero, ElectricSQL, and Durable Object WebSocket streaming for a Vercel/Linear-grade Terraform UI.

---

## 1. Project Comparison Matrix

| Project | Analysis | License | Runtime / Infra | Native `cloud {}` (`tfe.v2`)? | Strongest Patterns to Study |
| --- | --- | --- | --- | --- | --- |
| **OTF** (`leg100/otf`) | [otf.md](./otf.md) | MPL-2.0 | Go monolith + Postgres + agents | **Full** (`cloud {}` + `hashicorp/tfe` + `go-tfe`) | `hack/go-tfe-tests.bash` (runs 70+ official `go-tfe` tests), dual-mounted `/signed/{sig.exp}/` router, recursive `?include=` JSON:API includer, centralized `Authorizer` + `ParentResolver`, two-level priority run queue. |
| **Terrakube** (`terrakube-io/terrakube`) | [terrakube.md](./terrakube.md) | Apache-2.0 | Java 25 / Spring Boot + K8s + Postgres + Redis | **High** (`cloud {}` + UI + Registry) | 3-tier RBAC (`Team -> Project -> Workspace`), 5-tier internal token partitioning (`EXECUTOR_SERVICE` scoped per `jobId`), DAG-validated Run Triggers with state-delta check, Drift Detection rules, resumable SSE log protocol. |
| **WebbPulse** (`WebbPulse/WebbPulse-Terraform`) | [webbpulse.md](./webbpulse.md) | **PolyForm Strict 1.0.0** *(study only — no commercial use/mod)* | Python / FastAPI / Lambda / Step Functions / Fargate / DynamoDB / S3 | **High for CLI `cloud {}`** *(minimal management API)* | Closest serverless blueprint to Cloudflare Workflows + Containers; goldmine of `go-tfe`/CLI wire details (`TFP-API-Version`, `307` state redirect, `STX`/`ETX` log framing, `test_cloud_block.py` & `test_workload_identity.py` with zero-provider `terraform_data`). |
| **Tofugraph** (`tofugraph/tofugraph`) | [tofugraph.md](./tofugraph.md) | MIT | Cloudflare Workers + DO SQLite | HTTP backend only | 3-tier DO hierarchy (`RootDO`/`TenantDO`/`StateDO`), `serialize()` mutex + defense-in-depth DO RBAC, PR #11 write-ticket & refused-state recovery staging (`tx_unsaved`), Miniflare + real `tofu`/`terraform` E2E harness. |
| **Takosumi** (`takos-inc/takosumi`) | [takosumi.md](./takosumi.md) | Source-available / OSS *(check release-digest self-host block)* | Cloudflare Workers + D1 + R2 + DO + **Cloudflare Containers** | Custom API (no `tfe.v2`) | Hardened ephemeral Container runner (non-root, baked provider mirror, `keepalive=0`, trusted DO relay keeping R2/keys out of container), byte-native AES-GCM v2, Miniflare Container proxy testing, lessons from DO 15-min alarm limits & detachment. |
| **Infrawrench** (`Infrawrench/Infrawrench`) | [infrawrench.md](./infrawrench.md) | **BSL 1.1** *(study only — no production use until 2030)* | TypeScript + Workers + DO SQLite + R2 | HTTP backend only | One SQLite DO per workspace (`TerraformStateDO`), upload-first R2 + synchronous SQLite CAS with orphan cleanup, non-destructive `restoreVersion` (`serial = max + 1`), strict `401`/`403` refusal invariant. |
| **Terraform State Manager** (`bmanojlovic/terraform-state-manager`) | [terraform-state-manager.md](./terraform-state-manager.md) | MIT | Cloudflare Workers + D1 + R2 | HTTP backend only | `TSM1` 64 KiB streaming chunked AES-256-GCM over Web Streams + `FixedLengthStream` + multi-key `STATE_KEY_<id>` keyring rotation + ETag-pinned reads + `@cloudflare/vitest-pool-workers` D1 migration tests. |
| **Statesman** (`Ripwords/statesman`) | [statesman.md](./statesman.md) | MIT | TypeScript / Nuxt 4 / Nitro / Postgres / S3 | HTTP backend only | Mandatory pre-write AES-256-GCM with AAD-bound variables, crash-safe write ordering + ULID orphan-sweep grace period, 2-level RBAC + strict 401 vs 403, `tests/integration/storage.conformance.ts`, real-`terraform` Vitest E2E suite. |
| **InfraWeave** (`infraweave-io/infraweave`) | [infraweave.md](./infraweave.md) | Apache-2.0 | Rust / Lambda / ECS Fargate / DynamoDB / S3 (and Azure) | None (IDP CRD model) | `CloudProvider` trait + `GenericCloudHandler` abstraction, ephemeral runners fetching vars at runtime with `job_id` integrity checks, crash-guarded runner + read-time liveness reconciliation, DB-driven `next_drift_check_epoch` drift scheduling. |

---

## 2. Best Architectural Patterns to Adopt

Synthesizing the strongest verified decisions across all nine implementations and late-2026 Cloudflare primitives:

### Control Plane & API Layer (`tfe.v2`)
1. **Mount `/api/v2/*` cleanly + dual signed-URL routing (OTF + WebbPulse):** Serve `/.well-known/terraform.json` (`tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, `login.v1`), return `TFP-API-Version: 2.6+` on `204 /api/v2/ping`, and support HMAC-signed URLs that tolerate `?offset=&limit=` query parameters for Terraform CLI log reads and state/config transfers.
2. **Composable JSON:API `?include=` resolver (OTF):** Build a dedicated JSON:API serializer with recursive `?include=workspace,plan,apply,configuration-version` support, kebab-case `meta.pagination`, and strict `application/vnd.api+json` error objects (`errors: [{ status, title, detail, source }]`) so `hashicorp/go-tfe` and `hashicorp/terraform-provider-tfe` work out of the box.
3. **Exact CLI wire compatibility (WebbPulse + `hashicorp/terraform`):**
   - `307 Temporary Redirect` to short-lived presigned R2 URLs for state downloads (so Go's HTTP client strips the `Authorization: Bearer` header automatically).
   - `STX` (`0x02`) / `ETX` (`0x03`) framing on plan/apply `log-read-url` responses, plus holding `plan.status = "running"` until the approval confirmation checkpoint is durably persisted.
   - Support two-step state version uploads (`hosted-state-upload-url` / `hosted-json-state-upload-url` for Terraform >= 1.7+) alongside inline base64 compatibility.

### State Authority, Locking & Encryption
4. **D1 + Per-Workspace SQLite DO + R2 Topology (Infrawrench + Tofugraph + TSM):**
   - **D1:** Organization catalog (Projects, Workspaces, Teams, RBAC grants, Variable Sets, SHA-256 API token hashes, OIDC provider configs, searchable Run & Audit indexes).
   - **`WorkspaceDO` (SQLite Durable Object, one per workspace):** Authoritative single-threaded coordinator for state locks, monotonic `serial` & `lineage` CAS checks, FIFO run queue (with speculative-plan concurrency bypass), run triggers, and live UI state deltas.
   - **R2:** Write-once (`onlyIf: { etagDoesNotMatch: "*" }`) encrypted state files, config tarballs, plan binaries, and archived gzipped logs. Never store state blobs in DO SQLite.
5. **Streaming Chunked Envelope Encryption + Zero-Downtime KEK Rotation (TSM + Takosumi + Statesman + Secrets Store):**
   - Store 256-bit KEKs (`KEK_V1`, `KEK_V2`) and R2 SSE-C keys (`STATE_SSE_KEY_V1`, `STATE_SSE_KEY_V2`) in versioned Cloudflare Secrets Store slots (staying well within the 100-secret/account quota and 65 KB per-secret limit).
   - Encrypt every R2 state/plan blob using 64 KiB streaming chunked AES-256-GCM (`FixedLengthStream`) with a per-object random 256-bit DEK and context-bound AAD (`<type>:<workspaceId>:<objectId>`).
   - Envelope-encrypt sensitive variables and the OIDC RSA private key in D1 with the same KEK keyring; rotate KEKs via a background Cloudflare Workflow that only re-wraps 32-byte DEKs.
6. **Crash-Safe State Writes & Recovery (Infrawrench + Tofugraph PR #11 + Statesman):**
   - Upload encrypted blob to R2 first -> commit metadata/pointer synchronously inside `WorkspaceDO` `transactionSync()` -> delete R2 orphan on CAS failure (plus scheduled orphan sweep).
   - Support non-destructive state rollback (`serial = max + 1`) and refused-state staging so operators can recover interrupted runs without losing state history.

### Execution, Workflows, Containers & OIDC
7. **Cloudflare Workflows for Run Orchestration (WebbPulse + Takosumi lessons):**
   - Replace DO alarms with `WorkflowEntrypoint`: `queue -> plan (Container) -> waitForEvent("approval", timeout) -> apply (Container) -> post-run (Run Triggers + GitHub status)`.
   - Set `retries: { limit: 0 }` on `apply` steps and implement explicit force-cancel cleanup (destroy container -> terminate workflow -> release `WorkspaceDO` lock) since `instance.terminate()` skips `finally` blocks.
   - Run scheduled Drift Detection via native Workflow `schedules` (following Terrakube's rules: ignore refresh-only/destroy runs, never clear `drifted` on failed checks, auto-pause after N consecutive failures).
8. **Hardened, Ephemeral, Abstracted Runners on Cloudflare Containers (Takosumi + WebbPulse + InfraWeave):**
   - Define a clean `RunnerProvider` port (`startPhase`, `streamLogs`, `cancelPhase`, `getHealth`) with `CloudflareContainerRunner` as the 1.0 adapter (`schedulingPolicy: "durable-object"`, multi-version `linux/amd64` Terraform images `>1.17`, `standard-1` 4 GiB baseline, `renewActivityTimeout()` heartbeat, `destroy()` after every phase).
   - Zero ambient R2/Secrets Store/Cloudflare credentials inside the runner container; relay state/config/logs via scoped short-lived phase tokens (`EXECUTOR_SERVICE` pattern from Terrakube) and pass decrypted variables + OIDC JWTs over loopback HTTP POST body.
9. **Dual OIDC Strategy (Cloudflare Federated Credentials + Self-Hosted TFC OIDC Issuer):**
   - Host `/.well-known/openid-configuration` + `/.well-known/jwks.json` (static/cached JWKS, explicit `kid` JWS header for Azure/GCP/AWS compatibility) to mint dynamic per-workspace, per-run-phase `TFC_WORKLOAD_IDENTITY_TOKEN` JWTs (`sub: organization:<org>:project:<proj>:workspace:<ws>:run_phase:<plan|apply>`) for Terraform providers inside containers, with extensible per-provider audience & claim templates (AWS, GCP, Anthropic, OpenAI, custom).
   - Complement with Cloudflare's native `bindings.federatedCredential` / `bindings.oidcToken` for control-plane-level authentication where appropriate.

### Security, Auth & Frontend Sync
10. **Cloudflare Access + 3-Tier Granular RBAC (Terrakube + OTF + Cloudflare Primitives):**
    - Verify `Cf-Access-Jwt-Assertion` cryptographically against `cdn-cgi/access/certs` (never rely on `ctx.access`, which is `undefined` when Static Assets are enabled).
    - Configure path-scoped Bypass Access rules on `/.well-known/*`, `/oauth/token`, `/api/v2/*`, `/webhooks/github` while keeping Access SSO on Web UI + `/oauth/authorize` (`terraform login` PKCE).
    - Enforce 3-tier RBAC (`Org Role -> Team -> ProjectAccess -> WorkspaceAccess`) inside a centralized `Authorizer` with strict `401` vs `403` semantics.
11. **Hybrid TanStack DB + Durable Object WebSocket + Dedicated `RunLogDO` (Frontend Research):**
    - Use **TanStack DB (`@tanstack/react-db`)** over a single multiplexed Hibernated WebSocket (`OrgHubDO`) for sub-millisecond reactive relational UI state (projects, workspaces, runs, drift, variables metadata) with strict server-side RBAC filtering and tombstones on revocation.
    - Route multi-MB Terraform plan/apply logs through a dedicated **`RunLogDO`** (resumable WebSocket/SSE with sequence numbers + `?afterSeq=`) flushing completed logs + line indexes to **R2** for byte-range virtualized rendering.

---

## 3. Critical Pitfalls & Anti-Patterns to Avoid

| Source | Pitfall Discovered | How Our Architecture Prevents It |
| --- | --- | --- |
| **Tofugraph PR #11** | Storing state/history blobs inside DO SQLite hit the 128 MB DO memory limit, forcing max state size down from 32 MiB to 8 MiB. | Store **only** metadata/locks/indexes in DO SQLite; stream all encrypted state/plan blobs directly to/from **R2**. |
| **Takosumi** | DO `alarm()` orchestration hit the 15-min timeout and `enable_request_signal` aborted in-flight applies mid-mutation. | Orchestrate runs with **Cloudflare Workflows** (unlimited step duration), keep applies detached from HTTP request signals, and enforce at-most-once state commit receipts. |
| **Terraform State Manager** | Storing Terraform locks in D1 alone caused `SELECT -> INSERT` race conditions (HTTP 500s) and unguarded state overwrites. | Enforce all locking, `serial`, and `lineage` checks synchronously inside single-threaded **`WorkspaceDO`** (`transactionSync()`). |
| **Statesman** | Synchronous raw body uploads hit serverless payload limits (4.5 MB on Vercel); static encryption key without rotation; full decrypted state shipped to browser for client-side diffing. | Use presigned R2 direct uploads + streaming chunked AEAD with rotatable Secrets Store KEKs; compute/redact plan & state diffs server-side. |
| **Cloudflare Secrets Store** | 100 secrets / 1 store per account quota (65,536 bytes max per secret) prevents storing per-workspace Terraform variables directly as individual Secrets Store entries. | Store only versioned 256-bit KEK & R2 SSE-C key slots in Secrets Store; envelope-encrypt workspace/variable-set secrets in DO SQLite and keep OIDC RSA keys envelope-encrypted in D1 for zero-redeploy keypair rotation. |
| **Cloudflare Access + Static Assets** | `ctx.access` is `undefined` on Workers serving Static Assets. | Always verify `Cf-Access-Jwt-Assertion` JWTs directly against Access JWKS (`cdn-cgi/access/certs`). |
| **Cloudflare Workflows** | `instance.terminate()` does **not** run `finally` blocks; `waitForEvent` types reject dots (`.`). | Explicit force-cancel orchestration destroys Container + terminates Workflow + unlocks `WorkspaceDO`; use `[a-zA-Z0-9_-]` event types only. |
| **WebbPulse / Infrawrench Licenses** | PolyForm Strict 1.0.0 & BSL 1.1 prohibit commercial/production reuse or code copying. | Clean-room implementation in TypeScript; use only documented protocol behavior and architectural lessons. |

---

## 4. Compatibility & Integration Test Suite Strategy

Full details, exact env vars, test file lists, and Terraform 1.17+ protocol sequences are catalogued in **[integration-test-suites.md](./integration-test-suites.md)**.

Because HashiCorp publishes no public OpenAPI spec or standalone conformance suite for HCP Terraform, we will build a **3-tier compatibility verification pyramid**:

1. **Tier 1 — Fast `workerd` / Vitest Unit, Storage & Protocol Contract Tests** *(seconds, every commit)*
   - Port storage/crypto conformance patterns from `Statesman` & `TSM` (`@cloudflare/vitest-pool-workers` + D1 migrations + DO race-condition CAS tests + Miniflare Container proxy tests from `Takosumi`).
   - Verify JSON:API wire schemas, `?include=` expansion, `TFP-API-Version` headers, RBAC `401`/`403` matrices, webhook HMAC verification, and envelope KEK rotation.
2. **Tier 2 — Real Stock Terraform (`>1.17`) Black-Box E2E Suite** *(1–2 min, every PR)*
   - Clean-room TypeScript/Vitest harness modeled on `WebbPulse`'s `test_cloud_block.py` & `test_workload_identity.py` + `Tofugraph`'s fake-GitHub E2E harness, executing **real stock `terraform` (>1.17)** using built-in `terraform_data` (zero cloud cost):
     - `terraform login` (OAuth PKCE flow), `init`, `plan` (speculative & normal), `plan -out` + saved plan apply + stale plan rejection, `apply`, `destroy`, `output`, `state list/pull/push/mv/rm`, lock contention & `force-unlock`, `import`, `-target`, `-replace`, `-refresh-only`, and OIDC Workload Identity JWT verification inside a live container run.
     - Plus the **cutover & disaster-recovery test**: migrate a workspace, verify zero-diff plan, interrupt an in-flight run, recover state, and destroy cleanly.
3. **Tier 3 — Upstream Official HashiCorp Conformance Suites** *(CI gate)*
   - **`hashicorp/go-tfe` integration suite** (adapted from `OTF`'s `hack/go-tfe-tests.bash`): run ~70+ official `*_integration_test.go` tests directly against our server via `ENABLE_TFE_INTEGRATION_TESTS=true TFE_ADDRESS=... TFE_TOKEN=...`.
   - **`hashicorp/terraform-provider-tfe` acceptance suite**: run `TF_ACC=1` `TestAccTFE*` suites for `tfe_project`, `tfe_workspace`, `tfe_variable`, `tfe_variable_set`, `tfe_run_trigger`, `tfe_team*`, `tfe_outputs` — proving our self-hosting Terraform module works with the official provider.
   - **`hashicorp/terraform` `internal/cloud/e2e`**: run selected upstream CLI cloud-backend E2E tests (`migrate_state_single_to_tfc_test.go`, `cloud_plan_test.go`) directly against our endpoint.

---

## 5. Individual Research Documents

- [otf.md](./otf.md) — `leg100/otf`
- [terrakube.md](./terrakube.md) — `terrakube-io/terrakube`
- [webbpulse.md](./webbpulse.md) — `WebbPulse/WebbPulse-Terraform`
- [tofugraph.md](./tofugraph.md) — `tofugraph/tofugraph`
- [takosumi.md](./takosumi.md) — `takos-inc/takosumi`
- [infrawrench.md](./infrawrench.md) — `Infrawrench/Infrawrench`
- [terraform-state-manager.md](./terraform-state-manager.md) — `bmanojlovic/terraform-state-manager`
- [statesman.md](./statesman.md) — `Ripwords/statesman`
- [infraweave.md](./infraweave.md) — `infraweave-io/infraweave`
- [integration-test-suites.md](./integration-test-suites.md) — Official HashiCorp & Community Integration Test Suites
- [../research/frontend-sync-engines.md](../research/frontend-sync-engines.md) — Local-First Sync Engine Recommendation (TanStack DB vs. LiveStore vs. Alternatives)
- [../research/cloudflare-primitives.md](../research/cloudflare-primitives.md) — Late-2026 Cloudflare Primitives Technical Reference

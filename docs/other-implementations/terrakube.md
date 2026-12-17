# Terrakube

## Overview & Metadata

| Field | Value |
| --- | --- |
| **Repository** | <https://github.com/terrakube-io/terrakube> (default branch: `main`) |
| **License** | **Apache License 2.0** ([`LICENSE`](https://github.com/terrakube-io/terrakube/blob/main/LICENSE)) — permissive commercial & internal modification permitted |
| **Language / Stack** | Backend: **Java 25**, **Spring Boot 4.1.2**, Yahoo Elide 7.2.0 (JSON:API + GraphQL), Quartz 2.5.2, Fabric8 K8s client 8.0.0, Liquibase, Groovy 6.0.0, JGit 7.8.1 ([`docs/contributing/code-map.md`](https://github.com/terrakube-io/terrakube/blob/main/docs/contributing/code-map.md)). Frontend: **React 19.3**, **TypeScript 6**, Ant Design 6, Vite 8 (`ui/`). |
| **Deployment Model** | Multi-service **Kubernetes** (Helm chart) or Docker Compose (`docker-compose/`). Four runtime services (`api`, `executor`, `registry`, `ui`) plus external **PostgreSQL/MySQL/SQL Server**, **Redis/Valkey**, **Object Storage** (S3 / Azure Blob / GCS / local), and **Dex** (OIDC/SAML/LDAP identity federation). |
| **TFC Compatibility Level** | **High for CLI & `cloud {}` workflows; partial for `hashicorp/tfe` provider.** Implements Terraform Service Discovery (`/.well-known/terraform.json`), `terraform login`, and remote execution + state + projects + tags + policy checks under **`/remote/tfe/v2/`** (not `/api/v2/`). Its own primary management API is Elide JSON:API (`/api/v1`) and GraphQL (`/graphql/api/v1`), backed by its own Terraform provider rather than full `hashicorp/tfe` parity. |

---

## Architecture & Best Design Decisions

Terrakube's codebase (`690` production Java files in `api/`, `108` in `executor/`, `49` in `registry/`) is one of the most battle-hardened open-source IaC control planes in production, with extensive operational runbooks under [`docs/ops/`](https://github.com/terrakube-io/terrakube/tree/main/docs/ops).

### 1. API Routing & Single-Domain vs Multi-Domain Topology
- **Dual API surface:** Primary UI/automation CRUD is served via Yahoo Elide (`/api/v1` JSON:API and `/graphql/api/v1`), while CLI-driven Terraform workflows are served by a dedicated Spring controller (`RemoteTfeController`) mounted at `/remote/tfe/v2/`.
- **Single-domain route table validation:** Terrakube documents and CI-validates a declarative single-domain routing table ([`docs/single-domain/route-table.yaml`](https://github.com/terrakube-io/terrakube/blob/main/docs/single-domain/route-table.yaml), checked by [`scripts/check-route-table.py`](https://github.com/terrakube-io/terrakube/blob/main/scripts/check-route-table.py)) so the UI, API, private registry, and Dex can share one hostname without route collisions.

### 2. State Management, Locking & Cross-Workspace Sharing
- **Pluggable Object Storage + Retry Metrics:** State files, plan binaries, and step logs are stored in S3/Azure/GCS/local via storage adapters (`api/src/main/java/io/terrakube/api/plugin/storage/` and `executor/src/main/java/io/terrakube/executor/plugin/tfstate/`), wrapped in shared retry/metrics logic (`io.terrakube.common.storage.StorageRetrySupport`).
- **Workspace Locking:** Exposes `POST /remote/tfe/v2/workspaces/{id}/actions/lock` and `/unlock` for local runs (returning `409` JSON:API conflict if already locked) and respects workspace locks during job dispatch in `ScheduleJob`.
- **Project-Scoped & Consumer-List Remote State Sharing:** Supports `GET /remote/tfe/v2/workspaces/{workspaceId}/relationships/remote-state-consumers`, `GET /remote/tfe/v2/workspaces/{workspaceId}/current-state-version-outputs`, and `GET /remote/tfe/v2/state-version-outputs/{outputId}`, with project-level state sharing verified by `ProjectStateSharingIntegrationTest`.

### 3. Run Lifecycle, Two-Tier Queueing & Distributed Leases
- **Template Workflow Language (TCL):** Every run executes a YAML workflow (`flow: [...]`) supporting sequential steps: `terraformPlan`, `terraformApply` (with optional `requireSavedPlan`), `terraformDestroy`, `customScripts` (Bash or out-of-process Groovy), `approval`, and `policyEvaluation` (in-runner OPA on `plan.json` with `advisory` / `soft_mandatory` / `hard_mandatory` levels and 3-tier exemptions).
- **Two-Tier Queueing & Head-of-Line Protection (`io.terrakube.api.plugin.scheduler`):**
  1. Per-workspace serialization (with plan-only/speculative bypass).
  2. Three-tier global FIFO per executor target (`SchedulerReconciliationPerTargetFifoEnabled`), using guarded SQL queries (`isJobNextInDispatchOrderExecutableNotDeferred`) so jobs with no remaining executable steps never head-of-line block a queue.
- **Short-Lived Dispatch Lease (Never Held During Execution):** `ScheduleJob` acquires a Redis `ExecutionLease` (`job-execution-lock:<jobId>`, 90s TTL, 30s renewal, token-checked Lua release), claims `job-dispatch-claim:<jobId>:<stepId>` before submitting to an executor, and releases the lease in `finally` right after dispatch—never holding a distributed lock across long Terraform runs. Fails closed if Redis is unreachable.
- **Reconciliation & Watchdogs:** Includes `JobExecutionWatchdog` (Redis heartbeats from executor), `JobReconciliationSweep`, and `SpoolRecoveryService` for structured output recovery after transient API outages.

### 4. Log Streaming & Structured Output
- **Resumable SSE Over Redis Streams ([`docs/ops/live-output-stream-protocol.md`](https://github.com/terrakube-io/terrakube/blob/main/docs/ops/live-output-stream-protocol.md)):**
  - Two SSE endpoints: console (`GET /tfoutput/v1/organization/{orgId}/job/{jobId}/step/{stepId}/stream` from Redis stream `<jobId>`) and structured JSON context (`GET /context/v1/{jobId}/stream` from `<jobId>-context`).
  - Uses Redis Stream IDs (`<ms>-<seq>`) as `id:` and honors `Last-Event-ID`.
  - **Gap-free replay ordering:** Attaches the viewer to live fan-out *before* capturing the fan-out start cursor and replaying history from Redis; deduplicates IDs `<= cursor`.
  - **Slow-viewer isolation:** Each viewer runs on a virtual thread with a 1 MiB byte-bounded queue (`sse-subscriber-max-queued-bytes`). Slow clients get `event: end` (`reason: "overflow"`) and reconnect with `Last-Event-ID`, never stalling the shared reader or other viewers.
  - **Explicit control events:** `event: gap` (`trimmed` or `history-limited`, pointing clients to archived step logs) and `event: end` (`complete`, `rotate` after 30m with jittered reconnect, or `overflow`).
- **Dual-Channel Output:** Simultaneously streams human-readable console logs and incremental structured JSON snapshots (`planStructuredOutput`, `applyStructuredOutput`, `jobDiagnostics`, `terraformOutputs`) sanitized for sensitivity (`TerraformSensitivitySanitizer`).

### 5. Runner Abstraction & Microservice Token Partitioning
- **Persistent vs Ephemeral Executors:** `ExecutorService` abstracts `PersistentExecutorService` (`POST <executor>/api/v1/terraform-rs` returning `202` with a Redis doorbell `terrakube:executor-available`) and `EphemeralExecutorService` (launches Kubernetes `batch/v1` Jobs via Fabric8 Server-Side Apply).
- **Strict 5-Tier Internal Token Architecture (`InternalTokenClassifier`):**
  - `NOT_INTERNAL`, `WORKSPACE_EXECUTOR`, `EXECUTOR_SERVICE`, `REGISTRY_SERVICE`, `UNKNOWN_INTERNAL`.
  - Internal tokens NEVER inherit user group membership or superuser status.
  - `EXECUTOR_SERVICE` tokens are minted *per request* bound to a single `jobId` (and `stepId` for step writes), and can only transition jobs through active execution states—never out of `waitingApproval` or to `approved`.
  - `WORKSPACE_EXECUTOR` (runner step tokens exposed to user scripts/Terraform) can read their own job/step/state history, never write `Job`/`Step`/`History` or executor-owned context keys (`ContextController.EXECUTOR_OWNED_KEYS`).
  - Custom Groovy/Bash scripts run out-of-process (`GroovyProcessRunner`, `ProcessLauncher`) with host secrets scrubbed and PID namespace isolation.

### 6. Auth & 3-Tier Granular RBAC
- **3-Tier Model (`RbacV2Service`):** Organization `Team` -> Project `ProjectAccess` -> Workspace `Access`.
- **Role + Fine-Grained Matrix:** Predefined roles (`admin`, `write`, `plan`, `read`) supersede 12 granular boolean flags (`manage_state`, `manage_collection`, `manage_job`, `manage_workspace`, `manage_module`, `manage_provider`, `manage_vcs`, `manage_template`, `manage_policies`, `plan_job`, `approve_job`, `destroy_job`), while `custom` falls back to the boolean flags.
- **Explicit Run Rights & Branch Policy:** `JobRunRights`, `JobApprovalHook`, `RemoteTfeAutoApprovePermissionTests`, and `WorkspaceBranchPolicy` enforce that `terraform apply -auto-approve` requires explicit `approve_job` rights (not just `plan_job`), `terraform destroy` requires `destroy_job`, and `restrict_apply_to_configured_branch` blocks CLI applies on VCS-backed workspaces while still allowing speculative plans.

### 7. VCS Webhooks, Run Triggers, OIDC & Drift Detection
- **VCS Webhooks (`io.terrakube.api.plugin.vcs`):** Supports GitHub, GitLab, Bitbucket, Azure DevOps, plus repository-level consolidated webhooks (`RepoWebhook`), PR comments (`PrCommentService`), and delivery deduplication (`RepoWebhookDeliveryRepository`).
- **DAG-Validated Run Triggers (`io.terrakube.api.rs.workspace.trigger`, `io.terrakube.api.plugin.scheduler.trigger`):**
  - Enforces same-org invariant and no self-triggers (both application check and DB constraint `chk_run_trigger_no_self`).
  - **Asymmetric RBAC:** Creating/updating a trigger requires `canManage` on destination AND `canView` on source; deleting requires `canManage` on destination only.
  - **Cycle Prevention:** `WorkspaceGraphValidationService` validates full DAG acyclicity (including disabled edges to prevent dormant cycles) on `PRECOMMIT`.
  - **State-Delta Qualification:** Only fires downstream runs after state-changing steps (`terraformApply`, `terraformDestroy`, `customScripts`) that actually increment state serial or change state MD5—speculative plans and zero-change applies never trigger cascades.
  - **Transactional Safety:** Writes downstream jobs in `REQUIRES_NEW` (`RunTriggerJobWriter`) so DB commits complete before scheduling dispatch.
- **OIDC / Dynamic Credentials (`io.terrakube.api.plugin.token.dynamic`):**
  - Supports AWS, Azure, GCP, and Vault/OpenBao with separate plan vs apply `runPhase` claims (`DynamicCredentialsService.runPhase()`), optional project-in-subject claims, and pluggable signing (`PemDynamicCredentialSigner`, `AwsKmsDynamicCredentialSigner`).
  - **Resilient JWKS Serving:** Best-effort KMS public key warm-up on startup, lazy fallback with a 10s failure cache, 3s in-flight wait, HTTP `503` + `Retry-After: 10` on transient failures, `Cache-Control: no-store`.
- **First-Class Drift Detection & Scheduled Runs (`io.terrakube.api.plugin.scheduler.drift.DriftCheckService`):**
  - Runs via Quartz cron schedules (`Schedule` entity) or on-demand `JobVia.WORKSPACE_DRIFT`.
  - **Key correctness rules:** Only plain plan-only flows (`!isRefreshOnly()`, `!planDestroy`, `!planAndApply`) update workspace drift status; failed runs NEVER overwrite a `drifted` status with `clean`; tracks `drift_first_seen`, `drift_last_checked`, `drift_add`/`change`/`destroy`, and `drift_consecutive_failures` with automatic pause (`drift_auto_paused`, default threshold 5) to stop runaway failing drift schedules.

---

## Limitations & What to Avoid

1. **Heavy Always-On Infrastructure Footprint:** Requires 4 JVM/Node services (`api`, `executor`, `registry`, `ui`) + PostgreSQL + Redis/Valkey + Object Storage + Dex. Even a minimal single-worker Kubernetes setup consumes significant baseline compute/RAM (~$100+/mo managed) and cannot scale to zero.
2. **Severe Internal Package Coupling from Elide:** As honestly documented in [`docs/contributing/code-map.md`](https://github.com/terrakube-io/terrakube/blob/main/docs/contributing/code-map.md#L134-L155), binding JPA/Elide entities (`rs/`), 139 `@SecurityCheck` classes (`rs/checks/`), and 27 `LifeCycleHook` classes directly to Spring services (`plugin/`) created **89 leaf packages in a single strongly connected dependency cycle** (`rs -> plugin`: 265 imports; `plugin -> rs`: 435 imports). Avoid ORM-driven auto-API frameworks that intertwine persistence entities, auth checks, and workflow orchestration.
3. **Split API Surface (`/api/v1` vs `/remote/tfe/v2/`):** Mounting TFC endpoints under `/remote/tfe/v2/` instead of `/api/v2/` keeps Elide clean, but means Terrakube does *not* aim for full `hashicorp/tfe` Terraform provider compatibility—users must manage Terrakube via its own provider and API schema, while `RemoteTfeController` maintains a second parallel translation layer (`3,445` lines in `RemoteTfeService.java`).
4. **Quartz + JPA + Redis Operational Complexity:** Quartz `Job` instances bypass Spring AOP `@Transactional` proxies (forcing separate `*Transactions` helper beans), and coordinating Postgres transactions with Redis leases, Redis Streams, and Quartz triggers requires substantial defensive reconciliation (`JobReconciliationSweep`, `SpoolRecoveryService`, transactional outbox).
5. **Dual `WellKnownWebServiceImpl` Implementations:** Both `api/` and `registry/` maintain separate `/.well-known/terraform.json` controllers with subtly different blocks depending on single-domain vs split-domain deployments.

---

## TFC API & CLI Compatibility Details

### Service Discovery (`/.well-known/terraform.json`)
Served by [`api/src/main/java/io/terrakube/api/plugin/state/WellKnownWebServiceImpl.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/main/java/io/terrakube/api/plugin/state/WellKnownWebServiceImpl.java) (and a separate registry-only controller at [`registry/src/main/java/io/terrakube/registry/controller/WellKnownWebServiceImpl.java`](https://github.com/terrakube-io/terrakube/blob/main/registry/src/main/java/io/terrakube/registry/controller/WellKnownWebServiceImpl.java)):
- Advertises `state.v2` (`/remote/state/v2/`), `tfe.v2` (`/remote/tfe/v2/`), `tfe.v2.1` (`/remote/tfe/v2/`), `login.v1`, and (in single-domain mode) `modules.v1` and `providers.v1`.
- **Two `terraform login` modes:**
  - **Built-in Login Broker (recommended):** `client: "terraform-cli"`, `grant_types: ["authz_code"]`, PKCE S256, `authz: <api>/oauth/authorize`, `token: <api>/oauth/token`, `ports: [10000, 10010]` (tested in `CliLoginServiceTests` & `TerraformLoginBrokerIntegrationTests`).
  - **Direct Dex fallback:** delegates directly to Dex `/auth` and `/token` on `ports: [10000, 10001]`.

### Implemented `/remote/tfe/v2/*` Endpoints (`RemoteTfeController.java`)
Verified directly in [`api/src/main/java/io/terrakube/api/plugin/state/RemoteTfeController.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/main/java/io/terrakube/api/plugin/state/RemoteTfeController.java):
- **Handshake & Org:** `GET ping` (sets `TFP-API-Version: 2.5`, `TFP-AppName: Terrakube`, notably returns HTTP `404` which `go-tfe` accepts), `GET organizations/{org}`, `GET organizations/{org}/entitlement-set`, `GET organizations/{org}/capacity`, `GET organizations/{org}/runs/queue`.
- **Projects:** `GET/POST organizations/{org}/projects` (with `filter[names]`).
- **Workspaces & Tags:** `GET/POST organizations/{org}/workspaces`, `GET organizations/{org}/workspaces/{name}`, `PATCH workspaces/{id}`, `GET/PATCH workspaces/{id}/tag-bindings`, `POST workspaces/{id}/relationships/tags`, `GET workspaces/{id}/relationships/remote-state-consumers`.
- **Locking:** `POST workspaces/{id}/actions/lock`, `POST workspaces/{id}/actions/unlock` (note: no `force-unlock` route on `RemoteTfeController`).
- **State Versions & Outputs:** `POST workspaces/{id}/state-versions`, `GET workspaces/{id}/current-state-version`, `GET state-versions/{historyId}`, `GET workspaces/{id}/current-state-version-outputs`, `GET state-version-outputs/{outputId}`.
- **Configuration Versions:** `POST workspaces/{id}/configuration-versions`, `GET configuration-versions/{id}`, `PUT configuration-versions/{id}?ticket=...`, `GET configuration-versions/{planId}/terraformContent.tar.gz`.
- **Runs, Plans, Applies & Policy Checks:** `POST runs`, `GET workspaces/{id}/runs`, `GET runs/{id}?include=...`, `GET runs/{id}/run-events`, `POST runs/{id}/actions/apply`, `POST runs/{id}/actions/discard`, `GET plans/{planId}`, `GET applies/{applyId}`, `GET plans/logs/{p1}/{p2}?offset=&limit=`, `GET applies/logs/{a1}/{a2}?offset=&limit=`, `GET runs/{id}/policy-checks`, `GET policy-checks/{id}`, `GET policy-checks/{id}/output`, `POST policy-checks/{id}/actions/override`.
- **CLI Variables:** Parses CLI `-var`/`-var-file` strictly as HCL literals via `CliRunVariables` and gives them precedence over workspace variables (`job.variables_as_arguments = true`).

### Signed / Capability URLs
- **Config Uploads ([`ConfigurationUploadTicketService.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/main/java/io/terrakube/api/plugin/state/ConfigurationUploadTicketService.java)):** Returns an unauthenticated `upload-url` containing `?ticket=<expTimestamp>.<hmacSha256Hex>` bound to `contentId/expTimestamp` (default TTL 3600s) and streams through `SizeLimitedInputStream`.
- **Plan/Apply Logs (`RemoteTfeService.java` L2695–2835):** Embeds an AES-encrypted `jobId|issuedAt` capability token in the URL path (`/remote/tfe/v2/plans/logs/{part1}/{part2}`) so `go-tfe` can fetch logs without an `Authorization` header while appending `?offset=&limit=`. Expiration (`logReadUrlExpiryMinutes`, default 60m) is only enforced *after* the job reaches a terminal state, anchored at `max(job.updatedDate, issuedAt)`, returning HTTP `410 Gone` once expired.

### `hashicorp/tfe` Provider Compatibility
- **Limited.** Because Terrakube omits many management endpoints under `/remote/tfe/v2/` (variable sets, teams, OAuth clients, run triggers, agent pools, workspace variables CRUD) and mounts TFE at `/remote/tfe/v2/`, `hashicorp/tfe` is *not* a primary supported management path; Terrakube ships its own Terraform provider targeting `/api/v1`.

---

## Integration & E2E Test Suites

Terrakube has a massive JUnit/Spring Boot backend test suite plus Playwright UI E2E tests, sharded across CI runners via [`scripts/ci/test-shard.py`](https://github.com/terrakube-io/terrakube/blob/main/scripts/ci/test-shard.py) and [`.github/workflows/pull_request.yml`](https://github.com/terrakube-io/terrakube/blob/main/.github/workflows/pull_request.yml):

| Suite / Path | Framework & Mechanics | What It Covers | Real `terraform` CLI / `go-tfe`? |
| --- | --- | --- | --- |
| [`api/src/test/java/io/terrakube/api/TfcApiTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/TfcApiTests.java) (931 lines) & [`plugin/state/RemoteTfeServiceTest.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/plugin/state/RemoteTfeServiceTest.java) (1,600+ lines) | `@SpringBootTest` + RestAssured + WireMock/Mockito (`ServerApplicationTests` base class) | Handcrafted HTTP payloads mirroring `go-tfe` requests: ping, entitlements, workspaces CRUD/listing/tags/tag-bindings, state versions, outputs, config version upload tickets, runs, plans, applies, policy checks, projects. | **No.** Simulates `go-tfe` payloads via RestAssured rather than invoking real `terraform` or `hashicorp/go-tfe`. |
| [`RemoteTfeAutoApprovePermissionTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/RemoteTfeAutoApprovePermissionTests.java), [`RemoteTfeBranchPolicyTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/RemoteTfeBranchPolicyTests.java), [`RemoteTfeRunRightsTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/RemoteTfeRunRightsTests.java), [`RemoteTfeConfigurationVersionAccessTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/RemoteTfeConfigurationVersionAccessTests.java) | Spring Boot + RestAssured | Fine-grained RBAC enforcement on CLI runs across Org Team, Project Access, and Workspace Access: `-auto-approve` requires `approve_job`, `destroy` requires `destroy_job`, branch policies allow speculative plans while blocking applies, config version access isolation. | **No** (HTTP-level assertions). |
| [`DriftCheckIntegrationTest.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/DriftCheckIntegrationTest.java) (420 lines) | Spring Boot + RestAssured + JdbcTemplate | Scheduled & workspace drift runs, structured plan snapshot ingestion via `/context/v1/{jobId}/patch`, ensuring failed runs & destroy plans don't clear drift, consecutive failure auto-pause, spool backfill. | **No** (posts executor context patches directly). |
| [`DynamicCredentialsTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/DynamicCredentialsTests.java) (1,128 lines) | Spring Boot + RestAssured + WireMock | OIDC JWT minting for AWS/Azure/GCP/Vault, `runPhase` separation, JWKS & `/.well-known/openid-configuration`, PEM/KMS failure modes & `503 Retry-After`. | **No** (verifies JWT signatures & JWKS locally). |
| [`WorkspaceRunTriggerTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/WorkspaceRunTriggerTests.java), [`RunTriggerDispatchIntegrationTest.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/RunTriggerDispatchIntegrationTest.java), [`TerraformLoginBrokerIntegrationTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/TerraformLoginBrokerIntegrationTests.java), [`PostgresServerApplicationTests.java`](https://github.com/terrakube-io/terrakube/blob/main/api/src/test/java/io/terrakube/api/PostgresServerApplicationTests.java) | Spring Boot + RestAssured + PostgreSQL | DAG cycle prevention, state-delta trigger qualification, asymmetric trigger RBAC, PKCE `terraform login` broker flow, cross-org security (`CrossOrganizationSecurityIntegrationTest`), webhook v2/v3 ingestion. | **No.** |
| [`executor/src/test/java/`](https://github.com/terrakube-io/terrakube/tree/main/executor/src/test/java) (72 files) | JUnit 5 + Mockito | Structured output JSON parsing (`PlanStructuredOutputServiceTest`), sensitivity sanitization, binary cache recovery, backend storage adapters, process env scrubbing. | **No** (unit/mocked tests). |
| [`e2e/tests/`](https://github.com/terrakube-io/terrakube/tree/main/e2e/tests) (10 `.spec.ts` files) | Playwright (`@playwright/test`) | UI smoke tests against seeded stack (`workspace-runs.spec.ts`, `workspace-states.spec.ts`, `single-domain.spec.ts`, `org-general-settings.spec.ts`, etc.). | **No** (UI-only against seeded fixtures). |

### How We Can Reuse / Port Terrakube's Test Scenarios
- Terrakube's **security & edge-case test specifications** are gold for our TypeScript/Vitest integration tests (especially against Cloudflare Workers via `@cloudflare/vitest-pool-workers`):
  - Port the **RBAC matrix assertions** from `RemoteTfeAutoApprovePermissionTests`, `RemoteTfeBranchPolicyTests`, `RemoteTfeRunRightsTests`, and `CrossOrganizationSecurityIntegrationTest` (e.g., verifying `-auto-approve` checks `approve` permission, VCS workspaces allow speculative CLI plans but reject CLI applies).
  - Port the **Drift Check invariants** from `DriftCheckIntegrationTest` (ignore `refresh-only` & `destroy` plans, never clear `drifted` on failed run, auto-pause after N consecutive failures).
  - Port the **Run Trigger DAG & state-delta tests** from `WorkspaceRunTriggerTests` / `RunTriggerDispatchIntegrationTest` (dormant cycle detection on disabled edges, serial/MD5 delta check, asymmetric RBAC).
  - Port the **PKCE `terraform login` broker edge cases** from `CliLoginServiceTests` / `TerraformLoginBrokerIntegrationTests` (reject `plain` PKCE, validate loopback port bounds, single-use codes).

---

## Concrete Takeaways for Our Service

1. **Adopt Terrakube's 3-Tier RBAC Model (Org -> Project -> Workspace) + Predefined/Custom Role Resolution:** Our target system needs Projects + per-project/workspace RBAC. Modeling predefined roles (`admin`, `write`, `plan`, `read`) that resolve to explicit capability flags (`plan`, `approve`, `destroy`, `manage_state`, `manage_variables`, `manage_workspace`)—evaluated centrally in a pure TypeScript authorization module—cleanly covers `-auto-approve`, `-destroy`, and VCS branch policies without Elide's entity-coupling mess.
2. **Adopt Terrakube's Drift Detection State Machine:** Store `drift_status`, `drift_first_seen`, `drift_last_checked`, `drift_add`/`change`/`destroy`, `drift_consecutive_failures`, and `drift_auto_paused` on the workspace. Trigger via Cloudflare Cron Triggers / Durable Object Alarms, only update drift status from successful plain plan-only runs, never clear `drifted` on error, and auto-pause after 5 consecutive failures.
3. **Adopt Terrakube's Run Trigger Invariants:** Enforce DAG cycle detection across *all* edges (including disabled triggers), require `manage` on destination + `view` on source, and only cascade downstream runs when a state-changing run produces a state serial/MD5 delta.
4. **Adopt Terrakube's SSE Replay & Slow-Viewer Contract on Durable Objects:** Map Terrakube's `live-output-stream-protocol.md` onto a per-run Durable Object (storing log chunks in DO SQLite or R2 with monotonic sequence IDs): support `Last-Event-ID`, attach live listeners before reading replay history, emit explicit `gap` and `end` (`complete`/`rotate`/`overflow`) events, and drop slow viewers with a bounded buffer so one stalled browser tab never blocks log ingestion from a Cloudflare Container.
5. **Adopt Terrakube's Token Partitioning & Expiry Anchoring:** Strictly separate container/runner step tokens (read-only on run metadata, write-only on logs/structured context, never able to approve runs or read other workspaces) from user/CI API tokens. Anchor signed TFC log-read URL expiry to *job completion time* (`max(completed_at, issued_at) + TTL`) so long-running applies never hit a mid-stream `403`/`410`.
6. **Avoid Terrakube's Coupling & Split API Paths:** Keep our TFE API directly at `/api/v2/` (native `hashicorp/tfe` + CLI compatibility) with clean, acyclic TypeScript modules rather than an ORM-coupled auto-API framework.

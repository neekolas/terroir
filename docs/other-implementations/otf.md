# OTF (`leg100/otf`)

## Overview & Metadata

| Field | Value |
| --- | --- |
| **Repository** | <https://github.com/leg100/otf> (default branch: `master`; community fork `tofutf/tofutf` also exists, though `leg100/otf` itself remains active with Go 1.24+, `templ`, OpenTofu support, and K8s executor) |
| **License** | **Mozilla Public License 2.0 (MPL-2.0)** ([`LICENSE`](https://github.com/leg100/otf/blob/master/LICENSE)) — file-level weak copyleft; permits internal & commercial use and modification (modifications to MPL files must be disclosed if distributed). |
| **Language / Stack** | **Go** modular monolith (`otfd` server + `otf-agent` remote runner + `otf-job` K8s job binary + `otf` CLI), **PostgreSQL** (`pgx/v5`, `tern` migrations, `LISTEN`/`NOTIFY`), `gorilla/mux`, `DataDog/jsonapi`, `lestrrat-go/jwx/v2`, **templ** + Tailwind CSS + Alpine.js + SSE for the web UI (`internal/ui/`). |
| **Deployment Model** | **Single binary (`otfd`) + PostgreSQL** (zero Redis, zero S3/object storage required!). Supports single-node Docker/VM or multi-node HA Kubernetes (`charts/otfd`, `charts/otf-agent`) coordinated purely through PostgreSQL advisory locks + `LISTEN`/`NOTIFY`. Runners execute either embedded in `otfd`, as remote `otf-agent` daemons, or as ephemeral Kubernetes Jobs (`executor_kube.go`). |
| **TFC Compatibility Level** | **Highest of the three projects for both CLI and `hashicorp/tfe` provider.** Implements `/.well-known/terraform.json`, `terraform login`, and a broad `/api/v2/*` TFE JSON:API surface (organizations, teams, workspaces, tags, variables, variable sets, state versions, outputs, config versions, runs, plans, applies, logs, run triggers, agent pools/tokens, SSH keys, OAuth clients, notification configs), continuously verified by running **HashiCorp's own `go-tfe` integration test suite** in CI! |

---

## Architecture & Best Design Decisions

OTF is an architectural masterclass in clean Go modular-monolith design and faithful Terraform Enterprise protocol emulation.

### 1. Clean Domain-Driven Monolith & Reusable TFE API Plumbing (`internal/tfeapi/`)
Every domain package under `internal/` (`run`, `workspace`, `state`, `variable`, `configversion`, `organization`, `team`, `vcs`, `runner`, `module`, `notifications`, `sshkey`) separates core business logic (`service.go`), persistence (`db.go`), TFE JSON:API handlers (`api/tfe.go`), and internal agent API (`api/api.go`), while `internal/ui/` imports domain services in one direction (avoiding import cycles).

Three standout abstractions in [`internal/tfeapi/`](https://github.com/leg100/otf/tree/master/internal/tfeapi):
- **Dual-Mounted Signed URL Router ([`internal/tfeapi/api.go`](https://github.com/leg100/otf/blob/master/internal/tfeapi/api.go#L74-L83) & [`signer.go`](https://github.com/leg100/otf/blob/master/internal/tfeapi/signer.go)):** Every TFE handler is registered on *both* `/api/v2/` (authenticated via bearer token) and `/signed/{signature.expiry}/` (verified by `surl/v2` middleware with **`surl.SkipQuery()`**). That single pattern cleanly powers signed config upload URLs, state download/upload URLs, and log-read URLs while letting `go-tfe` freely append `?offset=&limit=` without invalidating the signature!
- **Composable Recursive JSON:API Includer ([`internal/tfeapi/includer.go`](https://github.com/leg100/otf/blob/master/internal/tfeapi/includer.go)):** Services register `IncludeFunc` callbacks by relation name (`organization`, `workspace`, `current_run`, `configuration_version`, `ingress_attributes`, `outputs`, `created_by`, etc.). The responder automatically resolves arbitrary comma-separated and dot-nested `?include=workspace.organization,current_run.configuration_version` queries on any `GET` response.
- **Typed Prefixed TFE IDs (`internal/resource`):** All IDs (`ws-`, `run-`, `plan-`, `apply-`, `sv-`, `cv-`, `varset-`, etc.) are typed `resource.TfeID` values, preventing ID mix-ups at compile time.

### 2. PostgreSQL-Only Event Bus, HA Leader Election & Storage
- **DB-Trigger Pub/Sub (`internal/pubsub/broker.go`):** Postgres triggers emit row-change payloads over `LISTEN`/`NOTIFY` into typed in-memory `Broker[T]` fan-outs (used for run scheduling, job allocation, VCS status reporting, run triggers, log tailing, and live UI SSE updates). Slow subscribers are evicted cleanly rather than deadlocking the broker.
- **Zero-Coordinator HA Clustering ([`internal/daemon/subsystem.go`](https://github.com/leg100/otf/blob/master/internal/daemon/subsystem.go)):** Autonomous subsystems are tagged `Exclusive: true` (`scheduler`, `job-allocator`, `runner-manager`, `run-triggerer`, `reporter`). All replicas run HTTP/TFE traffic, while PostgreSQL advisory locks (`WaitForExclusiveLock`) elect a single active node to run exclusive loops, failing over automatically on rolling upgrades or crashes.

### 3. Run Queueing & Two-Level Scheduling (`ALGORITHMS.md`, `internal/run/scheduler.go`)
OTF faithfully mirrors TFC's exact two-level queue semantics ([`ALGORITHMS.md`](https://github.com/leg100/otf/blob/master/ALGORITHMS.md)):
- **Workspace Queue (Runs):** Serializes non-speculative runs per workspace; the head run locks the workspace until it reaches a terminal state. **Speculative (`plan-only`) runs bypass the workspace queue** and transition immediately from `pending` -> `plan_queued`.
- **Global Queue (Run Phases):** Prioritizes phases across workspaces in TFC order: **(1) applies**, **(2) normal plans**, **(3) speculative plans**.
- **Workspace Locking ([`internal/workspace/lock_service.go`](https://github.com/leg100/otf/blob/master/internal/workspace/lock_service.go)):** Cleanly models locks held by *either* a `runID` or a `user.Username` inside a single DB transaction (`toggleLock`), enforcing `Unlock` vs `ForceUnlock` permissions and letting the `scheduler` wake automatically when a user unlocks a workspace.

### 4. Log Streaming & `STX`/`ETX` Chunking ([`internal/run/chunk.go`](https://github.com/leg100/otf/blob/master/internal/run/chunk.go), `tailer.go`)
- Stores immutable byte-offset log `Chunk` rows (`run_id`, `phase`, `_offset`, `chunk bytea`) framed with `STX` (`0x02`) at start and `ETX` (`0x03`) at phase end.
- `Chunk.Cut(offset, limit)` serves exact byte-range slices to `go-tfe`'s polling `LogReader`, while `tailer.go` tails live chunks via Postgres pub/sub to render real-time ANSI-to-HTML (`terminal-to-html`) over SSE in the web UI.

### 5. Pluggable Runner & Executor Abstraction (`internal/runner/`)
- **Unified Runner Protocol (`internal/runner/api/api.go`):** Both the embedded `otfd` runner and external `otf-agent` daemons speak the same HTTP protocol (`register`, `status`, `await-allocated-jobs`, `jobs/start`, `jobs/finish`, `jobs/{id}/await-signal` for graceful/force cancel, and `jobs/{id}/dynamic-credentials`).
- **Allocator (`internal/runner/allocator.go`):** Event-driven allocator tracks runner capacity and assigns jobs respecting organization-scoped agent pools and concurrency limits (agents can execute multiple phases concurrently).
- **Swappable Process vs K8s Job Executor ([`internal/runner/executor.go`](https://github.com/leg100/otf/blob/master/internal/runner/executor.go)):** Minimal 2-method interface (`SpawnOperation`, `currentJobs`) implemented by `executor_fork.go` (child OS process) and `executor_kube.go` (ephemeral Kubernetes Pod running `cmd/otf-job`), plus `internal/engine` supporting both Terraform and OpenTofu binary downloads and version checks.

### 6. Auth, Hierarchical RBAC & Parent Resolvers ([`internal/authz/authorizer.go`](https://github.com/leg100/otf/blob/master/internal/authz/authorizer.go))
- **Centralized Authorizer with Parent Resolution:** Every service calls `a.Authorize(ctx, action, kind, resourceID)` at its entry point. Child resources register a `ParentResolver` (e.g., `StateVersionKind -> WorkspaceID`, `RunKind -> WorkspaceID`), so workspace-level team policies (`read`, `plan`, `write`, `admin`) automatically govern all child resources without duplicating lookup logic.
- **TFC-Faithful Team Model ([`docs/docs/rbac.md`](https://github.com/leg100/otf/blob/master/docs/docs/rbac.md)):** Organization-level permissions (`owners` team, `manage-workspaces`, `manage-vcs`, `manage-registry`) + Workspace-level fixed permission sets (`read`, `plan`, `write`, `admin`), plus OAuth (GitHub, GitLab) / OIDC SSO and Google IAP support.

### 7. VCS Webhooks, Run Triggers, Remote State & Dynamic OIDC Credentials
- **VCS Integration (`internal/github/`, `internal/gitlab/`, `internal/forgejo/`, `internal/repohooks/`):** Supports GitHub Apps and OAuth VCS providers, path trigger patterns (`TriggerPatterns`), speculative PR plans, and `internal/run/reporter.go` which deduplicates commit status updates in an in-memory cache to avoid hitting GitHub's 1,000-status-per-commit rate limit!
- **Run Triggers (`internal/run/trigger/triggerer.go`):** Event-driven `Exclusive` subsystem listening on `WatchRuns`; when a run reaches `Applied`, queues runs on connected downstream workspaces (with configurable `auto-apply` on triggers).
- **Remote State Sharing (`internal/integration/remote_state_sharing_test.go`):** Supports `data "terraform_remote_state"` with `global-remote-state` and authorized consumer workspaces.
- **Variable Sets & Conflict Checking (`internal/variable/set.go`, `conflict_checker.go`):** Full TFC variable sets (global or workspace-attached) plus variable precedence/conflict detection.
- **OIDC Dynamic Credentials ([`internal/dynamiccreds/token.go`](https://github.com/leg100/otf/blob/master/internal/dynamiccreds/token.go)):** Mints RS256 JWTs for GCP, AWS, and Azure using exact TFC `TFC_*_PROVIDER_AUTH` environment variables, exposing `/.well-known/openid-configuration` and `/.well-known/jwks`. Explicitly sets the JWT `kid` header because Azure's provider rejects tokens without `kid`!

---

## Limitations & What to Avoid

1. **No Projects Concept (Impacts RBAC & OIDC Subject Format):** OTF only has `Organization -> Workspace`—**no Projects** (`docs/docs/dynamic_credentials.md` L61-66). Consequently, there is no project-level RBAC inheritance and OIDC `sub` claims omit `:project:<project>:` (`organization:<org>:workspace:<ws>:run_phase:<phase>`), diverging from modern HCP Terraform OIDC trust policies.
2. **No Drift Detection or Scheduled Runs:** OTF has no cron scheduler or drift-assessment subsystem—runs are triggered only via CLI, UI, API, VCS webhooks, or Run Triggers.
3. **All Blobs Stored in PostgreSQL (`BYTEA`):** State files (`state_versions.state`), config version tarballs, plan files, and every log chunk (`chunks.chunk`) are stored directly inside PostgreSQL tables (`internal/state/db.go`). While great for single-node simplicity, large states/logs cause Postgres bloat, WAL amplification, and expensive backups at scale—never put large binary artifacts or log streams in a relational DB when R2/S3 is available.
4. **Always-On Daemon + Stateful Postgres Advisory Locks:** `otfd` assumes persistent TCP connections (`LISTEN`/`NOTIFY`, advisory locks, in-memory `scheduler` and `allocator` maps). Does not map cleanly to serverless without re-architecting state/scheduling onto Durable Objects + Workflows.
5. **Single-Tenant vs Multi-Tenant Complexity & Incomplete Provider Registry:** Carries full multi-organization machinery (org creation, site admins, org tokens) that a single-org tool doesn't need, and implements a private **module** registry (`modules.v1`) but not a private **provider** registry (`providers.v1`).
6. **VCS Reporter Uses Commit Statuses, Not GitHub Check Runs:** `internal/run/reporter.go` posts legacy GitHub Commit Statuses rather than richer Check Runs with inline plan summaries/annotations.
7. **Dynamic Credentials Caveat:** Official docs note that only GCP dynamic credentials were fully E2E-tested by maintainers; AWS and Azure support has less test coverage (`docs/docs/dynamic_credentials.md` L27-28).

---

## TFC API & CLI Compatibility Details

### Service Discovery (`/.well-known/terraform.json`)
Implemented cleanly in [`internal/disco/disco.go`](https://github.com/leg100/otf/blob/master/internal/disco/disco.go):
- Advertises `modules.v1` (`/v1/modules/`), `motd.v1` (`/api/terraform/motd`), `state.v2` (`/api/v2/`), `tfe.v2` (`/api/v2/`), `tfe.v2.1` (`/api/v2/`), `tfe.v2.2` (`/api/v2/`), and `login.v1` (`internal/loginserver`).
- Note: Setting `TFP-API-Version: 2.5` (or higher, e.g. `2.6`) on every `/api/v2/*` response in middleware ([`internal/tfeapi/api.go`](https://github.com/leg100/otf/blob/master/internal/tfeapi/api.go#L55)) is essential for the `cloud {}` block.

### `terraform login`
Implemented in `internal/loginserver/` using standard OAuth2 Authorization Code + PKCE on localhost callback ports, verified end-to-end with real `terraform login` and `tofu login` via `goexpect` + Playwright in [`internal/integration/terraform_login_test.go`](https://github.com/leg100/otf/blob/master/internal/integration/terraform_login_test.go).

### Implemented `/api/v2/*` Endpoints
OTF covers the widest TFE v2 surface of all three projects:
- **Handshake:** `GET /api/v2/ping` (`204 No Content` + `TFP-API-Version: 2.5`).
- **Organizations & Tokens:** CRUD `/organizations`, `/organizations/{name}/entitlement-set`, `/organizations/{name}/authentication-token`, `/organizations/{name}/tags`.
- **Teams & Memberships:** CRUD `/organizations/{org}/teams`, `/teams/{id}`, team tokens, team memberships.
- **Workspaces & Locks & Tags:** Full CRUD `/organizations/{org}/workspaces`, `/workspaces/{id}`, lock/unlock/force-unlock, tag add/remove, SSH key assign/unassign, workspace team access.
- **Variables & Variable Sets:** Full CRUD workspace variables, organization variable sets, variable set variables, apply/remove variable sets to workspaces.
- **Configuration Versions:** `POST/GET /workspaces/{id}/configuration-versions`, `GET /configuration-versions/{id}`, `PUT /configuration-versions/{id}/upload`, `GET /configuration-versions/{id}/download`.
- **Runs, Plans, Applies, Run Triggers:** `POST/GET /runs`, `GET /workspaces/{id}/runs`, `GET /organizations/{org}/runs/queue`, `POST /runs/{id}/actions/{apply,discard,cancel,force-cancel}`, `GET /plans/{id}`, `GET /plans/{id}/json-output`, `GET /plans/{id}/logs`, `GET /applies/{id}`, `GET /applies/{id}/logs`, full CRUD `/run-triggers`.
- **State Versions & Outputs:** `POST/PATCH /workspaces/{id}/state-versions` (supports both inline base64 state *and* two-step signed `upload` URLs!), `GET /workspaces/{id}/current-state-version`, `GET /state-versions`, `GET/DELETE /state-versions/{id}`, `GET /state-versions/{id}/download`, `GET /workspaces/{id}/current-state-version-outputs`, `GET /state-versions/{id}/outputs`, `GET /state-version-outputs/{id}`.
- **Agent Pools, OAuth Clients, SSH Keys, Notifications:** Full TFE v2 CRUD endpoints matching `hashicorp/tfe` provider expectations (including documented minor OAuth Client differences in [`docs/docs/tfe_api.md`](https://github.com/leg100/otf/blob/master/docs/docs/tfe_api.md)).

### Signed URLs
All `upload-url`, `hosted-state-download-url`, `hosted-state-upload-url`, and `log-read-url` links are generated via `surl/v2` under `/signed/{signature.expiry}/...` (`surl.SkipQuery()`), avoiding bearer tokens on `go-tfe` artifact/log requests while sharing the exact same Go HTTP handlers.

---

## Integration & E2E Test Suites

OTF's test strategy is the **gold standard for TFC API compatibility verification** ([`docs/docs/testing.md`](https://github.com/leg100/otf/blob/master/docs/docs/testing.md), [`.github/workflows/build.yml`](https://github.com/leg100/otf/blob/master/.github/workflows/build.yml)):

| Suite / Path | Mechanics | What It Covers | Real `terraform` CLI / `go-tfe`? |
| --- | --- | --- | --- |
| **[`hack/go-tfe-tests.bash`](https://github.com/leg100/otf/blob/master/hack/go-tfe-tests.bash)** (`make go-tfe-tests`) | Downloads upstream `github.com/hashicorp/go-tfe@v1.41.0` via `go mod download`, points `TFE_ADDRESS` & `TFE_TOKEN` at a live `otfd` Docker Compose stack, and executes **~70+ official HashiCorp `go-tfe` integration tests** directly! | Organizations, tags, tokens, workspaces CRUD/lock/unlock/force-unlock/tags/SSH keys, runs create/list/cancel/force-cancel/discard, run triggers, plans, applies + apply logs, notification configs, teams & memberships, OAuth clients, config versions create/upload/download, variables & variable sets, state versions (incl. beta upload tests!), agent pools & tokens, SSH keys. | **Yes — real upstream `hashicorp/go-tfe` test suite!** |
| **[`internal/integration/`](https://github.com/leg100/otf/tree/master/internal/integration)** (~85 `*_test.go` files) | Spins up an in-process `otfd` daemon per test against real PostgreSQL + Squid provider-caching proxy + fake GitHub server (`internal/github/testserver`) + Playwright headless Chrome + real `terraform` & `tofu` binaries (`engineTestSpecs()`). | `cloud_block_ui_test.go` (`terraform init` with `cloud {}`), `terraform_login_test.go` (`goexpect` + Playwright consent + `terraform init`), `terraform_cli_cancel_test.go` & `terraform_cli_discard_test.go`, `remote_state_sharing_test.go` (`data "terraform_remote_state"`), `run_triggers_test.go`, `github_pull_request_test.go` (PR webhooks + trigger patterns + commit status verification), `variable_e2e_test.go` & `variable_set_ui_test.go`, `workspace_permissions_service_test.go`, `plan_permission_e2e_test.go` & `write_permission_e2e_test.go`, `cluster_test.go` (multi-node HA), `logs_test.go`, `dynamic_creds_test.go` (GCP), `agent_test.go`, `k8s.go` (`kind` cluster). | **Yes — real `terraform` AND `tofu` CLI binaries + Playwright.** |
| Unit tests (`internal/*/*_test.go`) | Standard `go test -short ./...` with mocked interfaces | Scheduler queues (`scheduler_test.go`), allocator (`allocator_test.go`), chunk cutting (`chunk_test.go`), JSON:API includer (`includer_test.go`), HCL rewriter, authz policies, variable conflict checker. | No (fast unit tests). |

### How We Can Reuse / Port OTF's Test Suites
1. **Run `hashicorp/go-tfe` Directly Against Our TypeScript/Cloudflare Service!** This is the single highest-leverage testing takeaway across all three projects. Because `hack/go-tfe-tests.bash` simply runs `go test` inside the downloaded `hashicorp/go-tfe` module against `TFE_ADDRESS` + `TFE_TOKEN`, **we can run the exact same `go-tfe` integration test suite unmodified against our `wrangler dev` or staging Cloudflare Worker** (adapting the test filter list for single-org mode and adding `TestProjects*` tests!).
2. **Adopt OTF's Provider-Caching Mirror Strategy (`hack/setup_mirror.sh` + local mirror):** Speeds up real `terraform`/`tofu` CLI integration tests dramatically and removes flaky registry network calls in CI.
3. **Port OTF's Fake GitHub Webhook & Status Harness Pattern (`internal/github/testserver`):** Testing PR speculative plans, trigger-pattern matching, and status-check reporting against a local mock GitHub HTTP server (as in `github_pull_request_test.go`) lets us run full VCS E2E tests deterministically in CI without touching real GitHub repositories.
4. **Port Key Scenario Tests:** `remote_state_sharing_test.go`, `run_triggers_test.go`, `terraform_cli_cancel_test.go`, `terraform_cli_discard_test.go`, and `terraform_login_test.go` provide clean blueprints for verifying CLI interactivity and cross-workspace workflows.

---

## Concrete Takeaways for Our Service

1. **Adopt `hashicorp/go-tfe` as Our External Compatibility Gate:** Build a `scripts/go-tfe-tests.sh` inspired by OTF's `hack/go-tfe-tests.bash` to verify `/api/v2/*` JSON:API compliance for Workspaces, Projects, Variables, Variable Sets, State Versions, Outputs, Configuration Versions, Runs, Plans, Applies, Logs, and Run Triggers—guaranteeing compatibility with both the Terraform CLI and the `hashicorp/tfe` provider.
2. **Adopt OTF's Composable JSON:API `?include=` Resolver & Signed URL Middleware in TypeScript:**
   - Implement a lightweight Hono/Worker middleware + `includer` registry supporting nested `?include=a.b,c` across all `/api/v2/*` GET endpoints.
   - Support path-signed URLs (`/signed/{sig}.{exp}/...`) that ignore query parameters (`?offset=&limit=`) for log streaming, alongside presigned R2 URLs for large state/config transfers.
3. **Adopt OTF's Parent-Resolver Authorization Architecture (Extended with Projects):** Implement a centralized `Authorizer` where child resources resolve upward (`StateVersion / Run / Variable -> Workspace -> Project -> Org`), evaluating team/user roles at each tier consistently for UI, `/api/v2`, and CLI requests.
4. **Adopt OTF's Two-Level Queue Priority Model:** Within each Workspace Durable Object, serialize non-speculative runs while letting speculative PR/CLI plans run immediately in parallel. Globally (or across a concurrency gate DO), prioritize **applies > normal plans > speculative plans**.
5. **Adopt OTF's VCS Status Deduplication & OIDC `kid` Detail:** Cache last-reported GitHub status/check state per run to avoid rate limits during rapid state transitions, and *always* include the `kid` JWS protected header on minted OIDC JWTs (plus the full `organization:<org>:project:<project>:workspace:<ws>:run_phase:<phase>` subject format that OTF lacked).
6. **Avoid Putting Blobs in SQL:** Unlike OTF's PostgreSQL `BYTEA` storage, keep all state JSON, config tarballs, saved plans, and archived logs in **Cloudflare R2**, keeping Durable Object SQLite / D1 lean for metadata, queues, locks, and live log chunks.

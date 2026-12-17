# InfraWeave

## Overview & Metadata

| Field | Value |
|---|---|
| **Repository** | `https://github.com/infraweave-io/infraweave` (inspected at commit `99b4d9f`, 2026-12-16). Companion org repos verified via GitHub/search (not cloned locally): `infraweave-frontend`, `aws-bootstrap`, `terraform-aws-infraweave-central`, `terraform-aws-infraweave-workload`, `terraform-azure-infraweave-central`, `actions`. |
| **License** | Apache-2.0 (`LICENSE`, `Cargo.toml`) |
| **Language & Stack** | Rust workspace (21 crates, edition 2021): Axum (`0.8`) HTTP API + `lambda_runtime` (`0.13`), AWS SDK (`dynamodb`, `s3`, `ecs`, `lambda`, `sts`, `ssm`, `cloudwatchlogs`, `sns`, `costexplorer`), Azure SDK (`azure_core`, `azure_identity`, `azure_storage_blob`, Cosmos DB / ACI via REST), OpenTofu (`tofu` CLI) + Open Policy Agent (`opa` CLI) inside an Alpine runner container (`terraform_runner/Dockerfile.runner.alpine`), Kubernetes Operator (`kube` `5.2`), Python SDK (`infraweave_py` via Maturin), CLI (`cli`), MCP server (`infraweave-mcp`), and AI chat (`infraweave-chat`). |
| **Deployment Model** | 100% serverless, hub-and-spoke ("Central" + per-project "Workload") inside your own AWS account(s) (Beta) or Azure subscription(s) (Preview), targeting ~$0 idle cost: **AWS** = API Gateway + Lambda (`internal-api-aws-unified`, `reconciler`, `gitops`) + DynamoDB + S3 + cross-account ECS Fargate tasks (`terraform_runner`) + CloudWatch Logs + SNS; **Azure** = Azure Functions (`internal-api-azure-unified`) + Cosmos DB + Blob Storage + Azure Container Instances (ACI). |
| **TFC Compatibility Level** | **None.** InfraWeave is *not* a Terraform Cloud drop-in and does not support `cloud {}` or TFE API v2. Instead, it is an opinionated Kubernetes-CRD-style **Internal Developer Platform (IDP) control plane** over OpenTofu: platform engineers publish versioned modules/stacks/providers/policies (`module.yaml`), and app developers submit declarative YAML claims (`kind: S3Bucket`) via GitOps webhooks, CLI (`infraweave apply`), Kubernetes Operator (`kubectl apply`), or Python SDK. |

---

## Architecture & Best Design Decisions

### 1. Hub-and-Spoke Control Plane & Multi-Cloud Provider Abstraction
- **`CloudProvider` trait & `GenericCloudHandler` (`env_common/src/interface/cloud_handlers.rs`, `defs/`)**:
  - Core business logic (`env_common/src/logic/`, `terraform_runner`, `reconciler`, `cli`) is decoupled from AWS/Azure SDKs behind a single `CloudProvider` async trait and `GenericCloudHandler` factory selected via `CLOUD_PROVIDER` (`aws`/`aws_direct`, `azure`, or `http`/`none` for thin CLI HTTP mode).
  - Even config parameter lookup (`read_config_parameter`: AWS SSM Parameter Store vs. Azure App Configuration) and Terraform backend injection (`set_backend`: S3 vs. AzureRM Blob) are dispatched behind this boundary.
  - `internal-api` compiles cloud backends behind additive Cargo features (`aws`, `azure`, `swagger`), with separate thin `main` entrypoints (`internal-api-aws-unified`, `internal-api-azure-unified`, `internal-api-local`) so deployment binaries never link the local auth bypass (`internal-api/README.md`).
- **Central vs. Workload blast-radius isolation (`env_aws_direct/src/direct_impl.rs`, `central_creds.rs`)**:
  - Central account hosts the control-plane API, DynamoDB metadata/registry tables, and module/change-record buckets.
  - Each target AWS account ("project") is a Workload environment containing its own ECS Fargate cluster, state bucket (`TF_BUCKET`), and IAM roles (`infraweave_api_execute_runner`, `infraweave_api_read_log`). The central API assumes cross-account roles only for the specific project and region being operated on.

### 2. Serverless Ephemeral Runner Orchestration (`terraform_runner`, `internal-api`)
- **Ephemeral container-per-run**:
  - **AWS (`env_aws_direct/src/direct_impl.rs` `start_runner_cross_account`)**: Assumes `infraweave_api_execute_runner` in the workload account, reads cluster/subnet/SG config from workload SSM Parameter Store (`/infraweave/{region}/{env}/workload_ecs_*`), and invokes `ecs:RunTask` (`LaunchType::Fargate`) with per-run CPU/memory overrides (`256`/`512` default) and `PAYLOAD` JSON + `TRACE_ID` (W3C `traceparent`) container env overrides.
  - **Azure (`internal-api/src/azure_handlers.rs` `start_runner`)**: Calls the ARM REST API (`Microsoft.ContainerInstance/containerGroups`) with `restartPolicy: "Never"` to launch a one-shot ACI container and streams container logs via ARM.
- **Workaround for env-var payload limits & stale-variable race guard (`terraform_runner/src/runner.rs`)**:
  - Because ECS/ACI container environment overrides have strict length limits (and shouldn't carry secrets), `PAYLOAD` excludes deployment variables. On startup, the runner fetches authoritative variables from DynamoDB/Cosmos DB (`fetch_deployment_variables`).
  - **Job ID integrity check (`ensure_valid_job_id`)**: The runner compares its actual container/task job ID against `deployment.job_id` stored alongside the variables in the DB. If they diverge (e.g., a newer run overwrote the deployment record), the runner aborts immediately rather than applying mismatched variables.
- **Full OpenTofu + OPA execution pipeline (`terraform_runner/src/runner.rs`, `terraform.rs`, `opa.rs`)**:
  1. **Crash-guarded execution**: Wraps the entire runner flow in `AssertUnwindSafe(...).catch_unwind().await` (`run_runner_flow_crash_guarded`) so even an unexpected Rust panic flushes a terminal `DeploymentStatus::Failed` status and emits a completion notification instead of stranding the deployment in a busy state.
  2. **Read-time ECS liveness check (`internal-api/src/aws_handlers.rs` `ecs_liveness_check`)**: If a runner container is OOM-killed or hard-terminated before writing its final status, reading a busy deployment queries `ecs:DescribeTasks` cross-account and flips `STOPPED`/`DEPROVISIONING` tasks to `Failed` with the ECS `stopped_reason`.
  3. **Dependency & dependant gates**: Before `apply`, verifies all declared upstream `dependencies` are `Successful` (else sets `WaitingOnDependency`); before `destroy`, blocks if live `dependents` exist (`HasDependants`).
  4. **Pre-cached provider mirror (`set_up_provider_mirror`)**: Downloads provider binaries, shasums, and signatures from internal object storage into a local filesystem mirror (with 120s per-download timeout) before `tofu init`, avoiding public registry throttling and speeding up cold containers.
  5. **Plan -> Show -> Graph -> OPA -> Apply -> State Capture**:
     - Runs `tofu init`, `validate`, `plan -out=planfile` (automatically adding `-lock=false` on read-only `plan` runs and allowlist-validating user CLI flags via `validate_flags`), `tofu show -json planfile` -> `tf_plan.json`, and `tofu graph` -> `graph.dot`.
     - Uploads `plan_output.json` and `graph.dot` to object storage and records sanitized `InfraChangeRecord` metadata (`sanitize_resource_changes_from_plan`).
     - Evaluates every published **OPA Rego policy** (`opa eval --input ./tf_plan.json --data ./env_data.json --data ./policy_input.json data.infraweave`) and aborts with `FailedPolicy` on any non-empty `deny` array.
     - On `apply`/`destroy`, applies the exact saved `planfile`, then **always runs `tofu state list` even if apply/destroy failed partway** so partial resources are still tracked in metadata.
     - **Sensitive output sanitization (`sanitize_terraform_output`)**: Walks `tofu output -json` and replaces any output where `sensitive == true` with `"(output sanitized)"` before saving to the DB.
     - **Trace & CLI arg redaction (`terraform_runner/src/terraform.rs`)**: Records only `TF_VAR_*` *names* (never values) on OpenTelemetry spans, sanitizes inline backend credentials in CLI args (`sanitize_cli_args`), and bounds error strings (`truncate_for_span`).

### 3. Security Model: Layered Defense in Depth
- **Upstream JWT verification + project-claim scoping (`internal-api/src/http_authz.rs`, `auth_handler.rs`)**:
  - Supports generic OIDC discovery (`.well-known/openid-configuration`) with **PKCE `S256`-only** enforcement (`plain` explicitly rejected) and redirect URI allowlisting (`auth_handler.rs`).
  - API Gateway (AWS) / EasyAuth (Azure) validates JWT signatures upstream; `internal-api` extracts `x-infraweave-verified-claims` / JWT claims and enforces `allowed_projects` on every project-scoped route (including comma-separated multi-project queries).
- **ABAC STS Session Tags for tenant isolation (`env_aws_direct/src/central_creds.rs`)**:
  - Instead of giving the central Lambda broad DynamoDB/S3 access across all projects, `central_creds.rs` assumes a scoped data-access role (`INFRAWEAVE_WORKLOAD_ACCESS_ROLE_ARN`) tagged with `WorkloadAccount=<project_id>` (and for publishing, `INFRAWEAVE_PUBLISH_ACCESS_ROLE_ARN` tagged with `PublishType`, `PublishName`, `PublishTrack`), scoped strictly to the current async request via `tokio::task_local!` (`with_workload_account`, `with_publish_scope`) and cached with a 5-minute expiry skew. AWS IAM policies can then enforce partition-key/prefix isolation at the IAM layer even if application code has a bug!
- **Rego-driven CI/CD Publish Authorization (`internal-api/src/publish_auth/README.md`)**:
  - Module/stack/provider/policy publishing requires CI OIDC tokens (first-class `github_oidc` extractor for `repository`, `repository_owner`, `ref`, `workflow_name`, `environment`, plus generic `raw` claims).
  - Authorizes publishes by evaluating a Rego policy loaded from cloud config (`AUTH_PUBLISH_REGO_POLICY_PARAMETER`, cached for 300s) — failing closed if unset or unreadable. Supports both one-repo-per-module (`tf-module-*`) and monorepo (`workflow_name`/`environment`) conventions, gating `stable` vs. `dev` tracks on `refs/heads/main`.
- **State storage & encryption**:
  - InfraWeave delegates Terraform state storage and encryption entirely to the workload CSP's native backend (`s3` in `env_aws_direct/src/backend.rs` and `azurerm` in `env_azure/src/backend.rs`). There is **no** application-layer state encryption in the Rust codebase; at-rest encryption (SSE-S3/KMS, Storage Account encryption) and bucket policies are provisioned by the companion `terraform-aws-infraweave-workload` / Azure Terraform modules *(not cloned locally; exact KMS/bucket encryption settings in those modules were not directly verified)*.

### 4. Serverless Drift Detection & Scheduling (`reconciler/src/main.rs`, `deployment_status_handler.rs`)
- **Database-driven next-check scheduling (no per-workspace cron rules)**:
  - Each deployment manifest declares `spec.driftDetection: { enabled, interval: "15m", autoRemediate, webhooks }` (`defs/src/deployment.rs`).
  - Whenever a run starts (or is in progress), `next_drift_check_epoch` is set to `-1` so the reconciler ignores busy deployments (`env_common/src/logic/api_infra.rs`).
  - When a non-destroy run reaches a terminal status (`Successful` or failure), `DeploymentStatusHandler::get_next_drift_check_epoch` computes `now_epoch_ms + parse_duration(interval)` and writes it to the deployment record (`env_common/src/interface/deployment_status_handler.rs`).
- **Stateless fan-out reconciler (`reconciler/src/main.rs`)**:
  - A periodic AWS Lambda (`reconciler`, triggered on a schedule in the companion Terraform module) queries `get_deployments_to_driftcheck()` (deployments with `0 < next_drift_check_epoch <= now`) and fans out `driftcheck_infra(...)` concurrently via `join_all`, attaching a dedicated OpenTelemetry span per deployment.
  - Non-remediating drift checks run `tofu plan -refresh-only -lock=false` and inspect `tf_plan.json`'s `resource_drift` array (`terraform_runner/src/terraform.rs`); if non-empty, they mark `has_drifted = true` and POST notifications to configured `webhooks` (best-effort; webhook failure does not fail the run).
  - Auto-remediating drift checks (`autoRemediate: true`) launch a full `tofu apply` to converge cloud state back to the claim.

### 5. UI / DX & Platform Ecosystem Ideas
- **Multi-surface developer experience**: Same control plane serves GitOps webhooks (`gitops`), CLI (`cli`), Kubernetes CRDs (`operator` + `crd-templator`), Python SDK (`infraweave_py` with `with deployment:` auto-cleanup context managers for integration tests), Backstage/Web UI (`infraweave-frontend`), and an **MCP server (`infraweave-mcp`)** so IDE agents can inspect deployments, logs, and modules under the user's existing JWT.
- **Cost Explorer attribution (`internal-api/README.md`)**: Automatically tags resources with `INFRAWEAVE_DEPLOYMENT_ID`, queries per-deployment and per-resource AWS Cost Explorer spend cross-account, and caches answers for 5 hours (`Cache-Control: private, max-age=18000`) to avoid Cost Explorer API billing spikes.
- **Local all-in-one dev mode (`internal-api-local`)**: Running `LOCAL_INFRA=1 cargo run -p internal-api-local` spins up a single `floci` container (emulating DynamoDB + S3), bootstraps tables/buckets, publishes sample providers/modules, and runs `infraweave/runner` in local Docker.
- **OpenTelemetry end-to-end trace stitching**: Propagates `TRACE_ID` (`traceparent`) from `internal-api` / `reconciler` -> ECS Fargate `ContainerOverride` -> `terraform_runner`, and flushes spans on a blocking thread (`spawn_blocking(force_flush_tracing)`) before Lambda freezes so spans aren't lost.

---

## Limitations & What to Avoid

1. **No native Terraform CLI / `cloud {}` / arbitrary root-module support**:
   - Developers cannot run standard `terraform plan`/`apply` against arbitrary `.tf` repos with a `cloud {}` block. Every piece of infrastructure must be pre-packaged, versioned, and published as an InfraWeave `Module` or `Stack` with `module.yaml` and deployed via YAML claims. This is great for an opinionated IDP, but completely incompatible with teams wanting a self-hosted HCP Terraform / TFC alternative.
2. **Heavy cloud-provider coupling & maintenance duplication**:
   - Despite the `CloudProvider` trait, AWS and Azure have separate handler crates (`env_aws_direct`, `env_azure`, `env_azure_direct`), separate API binaries, separate database query dialects (DynamoDB vs. Cosmos DB, including custom `deserialize_bool_from_int` shims for DynamoDB), and asymmetric maturity (e.g., `gitops` and `LOCAL_INFRA=1` only support AWS; Cost Explorer is AWS-only; `azure_handlers.rs` creates ACI containers with a hardcoded `sleep(25s)` in `terraform_runner/src/runner.rs` waiting for ACI's OAuth2 network endpoint!).
3. **Trusting upstream gateway headers without in-process JWT verification (`internal-api/src/http_authz.rs`)**:
   - `extract_jwt_claims` explicitly base64-decodes the JWT payload **without verifying its cryptographic signature**, relying entirely on API Gateway or Azure EasyAuth sitting in front. If the binary is ever exposed behind a misconfigured proxy or internal network, arbitrary `allowed_projects` claims can be forged. Always verify JWTs (e.g., Cloudflare Access JWKS) inside the Worker itself as defense in depth!
4. **No application-layer state encryption or state version diffing**:
   - Relies on raw S3 / Azure Blob Terraform backends (`terraform.tfstate`) with no built-in state version timeline, no state-to-state diff UI, and no app-level encryption beyond bucket SSE.
5. **Non-atomic concurrency/locking at the orchestration layer & ECS public IP default**:
   - `submit_claim_job` checks `is_deployment_in_progress` via a read-before-write (`env_common/src/logic/api_infra.rs`) rather than a conditional DynamoDB/DO lock, leaving a narrow TOCTOU window if two runs submit simultaneously (only caught later by Terraform's backend lock or `ensure_valid_job_id`).
   - `start_runner_cross_account` hardcodes `assign_public_ip(AssignPublicIp::Enabled)` (`env_aws_direct/src/direct_impl.rs:1173`), which enterprise private-subnet deployments typically disallow.
   - `post_webhook` (`terraform_runner/src/webhook.rs`) sends an unsigned `{"text": "..."}` POST with no HMAC signature, no retries, and no secret alias support (noted as a `TODO` in `defs/src/deployment.rs`).
6. **Hardcoded `linux_arm64` provider mirror target (`terraform_runner/src/runner.rs:293`)**:
   - `set_up_provider_mirror(handler, &module.tf_lock_providers, "linux_arm64")` hardcodes the architecture string rather than deriving it from runtime `ARCH`, risking mirror misses on `amd64` runners.

---

## Integration & E2E Test Suites

InfraWeave has an ambitious, real-emulator Rust integration test suite run via **`cargo-nextest`** (`.config/nextest.toml`, `.github/CI.md`, `integration-tests/`), testing **both AWS and Azure backends** on every CI run.

### Exact Paths & Frameworks Verified
- **Test runner & CI orchestration**:
  - `cargo-nextest` (`>= 0.9.152`, `.config/nextest.toml`) with exponential-backoff retries (up to 3), JUnit output, priority scheduling (slowest shared-fixture seeders run first), and `test-groups` concurrency caps (`k3s` max 2 threads, `python-sdk` max 1 thread).
  - Sharded across CI runners per cloud provider (`aws`, `azure`) using nextest filtersets (`TEST_SHARDS`, `TEST_JOBS` in `.github/CI.md`).
  - All integration tests compile into **one single binary** (`integration-tests/tests/it/main.rs`) to cut Rust link time while nextest still runs each test in an isolated process.
- **Containerized emulator harness (`integration-tests/src/scaffold.rs`, `shared.rs`, `reaper.rs`)**:
  - Uses `testcontainers` (`0.27.3`) + `bollard` (`0.20.1`) with a GHCR image mirror (`DOCKER_IMAGE_MIRROR`) to avoid Docker Hub rate limits.
  - Emulators: **`floci/floci:2.5.0`** (in-memory AWS DynamoDB + S3 + AWS provider target), **`floci/floci-az:0.17.0`** (Azure Cosmos DB + Blob), locally built **Azure Functions Python container**, **`rancher/k3s:v1.31.5-k3s1`** (Kubernetes operator tests), and **`jaegertracing/all-in-one:1.62.0`** (OTLP trace ingestion & query verification).
  - **Cross-process shared fixtures (`integration-tests/src/shared.rs`)**: Because nextest isolates every test in its own process, `shared_scaffold(Fixture::Providers | ProvidersAndModules | Runner)` uses a file lock so the first process starts & seeds emulators (writing endpoints to a state file) and subsequent processes attach to them; a dedicated reaper (`reaper.rs`) cleans up containers after the last test process exits.
- **Exact test modules under `integration-tests/tests/it/`**:
  - `runner.rs` — real OpenTofu execution via `run_terraform_runner_with_payload` against `floci`: module apply + runtime context & change record checks (`test_runner`), stack apply with variables (`test_runner_stack_with_variables`), and end-to-end apply + drift check + `next_drift_check_epoch` advancement (`test_reconcile_no_remediation`).
  - `runner_oci.rs` — OCI registry module/artifact runner flow.
  - `infra.rs` — claim applies (`dev`, `stable`, snake_case, nullable variables), `test_deployment_in_progress_with_job_status_check`, and module deprecation enforcement (existing deployments may modify, new deployments blocked).
  - `module.rs` & `stack.rs` — 20+ tests covering module/stack publishing, versioning, invalid providers, SBOM generation (`syft`), multi-provider stacks, lifecycle blocks, and multiline policies.
  - `provider.rs` — provider publishing (`aws-5`, region overrides).
  - `cli_http.rs` — HTTP-mode CLI calls against `internal-api` (`list`, `get`, 404 handling).
  - `operator.rs` — real `k3s` Kubernetes cluster testing the CRD operator and admission webhook (`test_operator`, `test_admission_webhook`).
  - `python_sdk.rs` — Python SDK end-to-end against local backend (`test_python_sdk_against_local_backend`).
  - `telemetry.rs` & `telemetry_shutdown.rs` — starts a real Jaeger container, exports OTLP spans with propagated `UPSTREAM_TRACEPARENT`, and polls Jaeger's query API to verify root/child spans arrive under the caller's trace ID (not just unit-testing span creation!).
- **Unit tests across crates**: e.g., `defs/src/tfvariable_test.rs` (HCL variable parsing), `env_aws_direct/src/central_creds.rs` (`task_local` scoping & STS session name bounds), `internal-api/src/auth_handler_tests.rs`, and `internal-api/src/publish_auth/` (compiles example `.rego` policies via `include_str!` so Rust/Rego schema drift breaks `cargo test`), plus shell script tests under `.github/scripts_test/`.

### Reusable Test Ideas for Our Service
1. **Crash-guard & container-liveness failure tests**: Test that a runner container crashing/OOMing mid-apply is automatically reconciled to `errored`/`failed` (never left permanently `running` or holding a workspace lock forever).
2. **Stale-job / run-ID mismatch guard test**: Verify a delayed container starting with an older `run_id` refuses to apply if the workspace has moved on or been cancelled.
3. **End-to-end drift check test**: Apply a fixture, trigger a `-refresh-only` drift check run, verify `resource_drift` detection updates workspace drift status and schedules `next_drift_check_at`.
4. **Telemetry wire verification**: Assert that trace context (`traceparent`) propagates from Worker -> Workflow -> Container -> OpenTofu/Terraform step spans and that sensitive `TF_VAR_*` values and backend credentials are redacted from logs/traces.
5. **Pre-seeded shared fixtures & single-target sharding**: Keep real-Terraform E2E suites fast by sharing immutable fixtures (provider mirror cache, Miniflare/R2 local bindings) across tests while isolating mutable state per workspace ID.

---

## Concrete Takeaways for Our Service

1. **Map InfraWeave's best serverless runner patterns directly onto Cloudflare Workflows + Containers**:
   - **Workflow (`WorkflowEntrypoint`) + Container (`Cloudflare Containers`)** maps cleanly to InfraWeave's `internal-api` -> ECS Fargate pattern — *except* Cloudflare Workflows gives us durable step retries, timeout enforcement, and sleep/approval gates natively without polling `ecs:DescribeTasks`!
   - **Still implement a container liveness / crash safety net**: Catch unexpected exits/OOMs in the container wrapper and in the Workflow step's `catch`/timeout handler so a dead container always marks the run `errored` and releases the workspace DO lock.
   - **Fetch variables/secrets inside the run via short-lived run-scoped token, never in container env-var overrides**: Mirrors InfraWeave's `fetch_deployment_variables` + `ensure_valid_job_id` pattern. Pass only `{ runId, workspaceId, apiBaseUrl, runToken }` to the Cloudflare Container; let the runner exchange its single-use/short-lived `runToken` for decrypted variables, config tarball, and state, validating `runId` matches the workspace DO's active run.
2. **Pre-warm / mirror Terraform providers in R2**:
   - InfraWeave's `set_up_provider_mirror` is a huge cold-start win for serverless containers. Caching commonly used Terraform/OpenTofu provider binaries in an R2 bucket (or serving a read-through R2 provider mirror via Worker) dramatically cuts `terraform init` time and eliminates HashiCorp/OpenTofu registry rate-limit flakiness inside ephemeral Cloudflare Containers.
3. **Adopt InfraWeave's DB-driven drift scheduling using Durable Object Alarms (even cleaner than Lambda polling)**:
   - InfraWeave's `next_drift_check_epoch` (set to `-1` while a run is active, recomputed to `now + interval` on terminal non-destroy completion) is an excellent pattern for serverless drift detection.
   - On Cloudflare, each workspace **Durable Object** can set a native `storage.setAlarm(nextDriftCheckAt)` whenever a run finishes (and cancel/defer the alarm while a run is active), eliminating periodic table scans altogether! Run `terraform plan -refresh-only -lock=false` (or `-detailed-exitcode`) inside a Container, parse `resource_drift` from `terraform show -json`, update workspace drift status, and fire HMAC-signed webhooks on drift.
4. **Always sanitize outputs, logs, and traces**:
   - Adopt InfraWeave's `sanitize_terraform_output` (scrubbing `sensitive: true` outputs before storing/displaying), `validate_flags` allowlist for any user-supplied Terraform CLI arguments, `sanitize_cli_args` for telemetry/logs, and always capturing `terraform state list` (or updated state) even on partial apply failures.
5. **Verify Cloudflare Access JWTs *inside* the Worker (don't repeat InfraWeave's trust-the-gateway shortcut)**:
   - Unlike `internal-api/src/http_authz.rs` (which decodes JWT claims without verifying signatures), always verify `Cf-Access-Jwt-Assertion` against Cloudflare Access's public JWKS inside our Worker middleware (and validate `aud`/`iss`/`exp`), and combine that with scoped TFE API tokens for CLI/CI access.
6. **Consider an MCP server & structured change records as Phase 2 DX wins**:
   - Persisting sanitized `plan_output.json` (`resource_changes` + `resource_drift`) in R2 alongside runs powers rich UI plan views, optional OPA/policy checks, and an eventual read-only MCP endpoint authenticated with the user's existing token — without sacrificing native `cloud {}` / TFE v2 compatibility.

---

### Verification Notes
- All file paths, line numbers, crate names, and architectural details for `infraweave-io/infraweave` were directly verified against commit `99b4d9f` (`2026-12-16`).
- Companion Terraform deployment repositories (`terraform-aws-infraweave-central`, `terraform-aws-infraweave-workload`, `terraform-azure-infraweave-central`, `aws-bootstrap`) and `infraweave-frontend` were confirmed to exist under `github.com/infraweave-io` via web search, but were **not** cloned locally; consequently, exact S3 bucket KMS policies, DynamoDB KMS settings, EventBridge schedule expressions for `reconciler`, and frontend component implementations in those companion repos could not be directly verified from source.

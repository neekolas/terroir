# WebbPulse-Terraform

## Overview & Metadata

| Field | Value |
| --- | --- |
| **Repository** | <https://github.com/WebbPulse/WebbPulse-Terraform> (default branch: `main`) |
| **License** | **PolyForm Strict License 1.0.0** ([`LICENSE`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/LICENSE)) — **strictly non-commercial, NO modification, NO redistribution.** Source-available for reading/research only; **cannot** be forked, copied, or deployed commercially. |
| **Language / Stack** | Backend: **Python** (**FastAPI** via AWS Lambda Web Adapter, one container image per domain: `workspaces`, `runs`, `github`, `registry`), **DynamoDB**, **S3** (with KMS), **SQS**, **AWS Step Functions**. Runner: **Python** container (`linux/arm64`) on **AWS ECS Fargate** wrapping pinned `terraform` / `tofu` binaries (`runner/versions.env`). Frontend: **Vite + React + TypeScript** SPA on CloudFront + S3 (`frontend/`). IaC: Self-hosted (`terraform/` applies the control plane itself). |
| **Deployment Model** | **Serverless AWS** — scale-to-zero control plane (API Gateway HTTP API + Lambda + DynamoDB + S3 + Step Functions) and ephemeral scale-to-zero runners (one Fargate task per plan phase and one per apply phase). Single-tenant, single fixed organization (`WebbPulse`). |
| **TFC Compatibility Level** | **High for native `cloud {}` CLI workflows, `terraform login`, and module/provider registry; intentionally minimal for management `hashicorp/tfe`.** Serves `/.well-known/terraform.json` from the SPA host and mounts the CLI-needed subset of `/api/v2/*` directly on the API host, proven end-to-end against unmodified `terraform` CLI binaries ([`backend/e2e/test_cloud_block.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_cloud_block.py)). |

---

## Architecture & Best Design Decisions

WebbPulse-Terraform is the **closest architectural cousin** to a serverless single-organization control plane on Cloudflare Workers + Workflows + Containers + R2. Its [`CLAUDE.md`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/CLAUDE.md) and [`README.md`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/README.md) document dozens of hard-won serverless design decisions.

### 1. API Composition & Routing
- **Dual Composition Invariant:** Root A ([`backend/app/common/composition/app.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/common/composition/app.py)) mounts all domains in a single FastAPI process for local dev and fast unit/integration tests; Root B (`app/domains/<name>/entrypoint.py`) builds one Lambda image per domain (`workspaces`, `runs`, `github`, `registry`) via lazy loaders. [`backend/tests/entrypoints/test_entrypoints.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/tests/entrypoints/test_entrypoints.py) enforces that Root A is *exactly* the union of all Root B apps.
- **Native `/api/v2` + Internal `/api/v1`:** Both share the exact same underlying services (`service.py`), so CLI runs, VCS runs, and UI runs are identical objects in DynamoDB.

### 2. State Management & Unified Native Locking
- **Zero Parallel State History Table:** S3 object versioning on `workspaces/<workspace_id>/terraform.tfstate` *is* the state history (`backend/app/domains/workspaces/state_versions.py`). TFE `sv-*` state version IDs and `wsout-*` output IDs encode the S3 Version ID directly—eliminating database-vs-object-store drift.
- **Unified S3 Native Lockfile ([`backend/app/domains/workspaces/locks.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/workspaces/locks.py)):**
  - Remote runs use Terraform ≥1.11's native S3 lockfile (`use_lockfile = true`, `terraform.tfstate.tflock` with `If-None-Match: *`).
  - CLI locks (`POST /api/v2/workspaces/{id}/actions/lock`) write **the exact same S3 `.tflock` object** with `If-None-Match: *` and an extra `WebbPulseLockedBy` JSON field (ignored by Terraform).
  - Unlocks perform conditional deletes (`If-Match: <etag>`), distinguishing CLI locks from engine locks (`LockedByUser` vs `LockedByRun`, matching `go-tfe`'s exact error wording) and refusing `force-unlock` if a non-speculative run is still active.
- **Audited Short-Lived State Downloads:** Raw state downloads require `state:download` (withheld from normal read sessions), log an audit event *before* signing, and return `307 Temporary Redirect` to a **60-second**, version-pinned presigned S3 GET (`Cache-Control: no-store`). Because Go's HTTP client drops `Authorization` headers on cross-host redirects, `go-tfe` cleanly follows the redirect to S3 without leaking the bearer token.
- **Controlled Cross-Workspace Output Sharing ([`backend/app/domains/workspaces/outputs_router.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/workspaces/outputs_router.py)):** Workspaces configure `global_remote_state` or explicit `remote_state_consumer_ids`. Run API tokens carry `state:read-outputs` and are enforced against the source workspace's sharing list; sensitive output values are stripped from the shared outputs route.

### 3. Durable Run Lifecycle & Step Functions State Machine
Defined declaratively in [`terraform/state_machines/run.asl.json`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/terraform/state_machines/run.asl.json):
- **10-State Run Machine:** `pending` -> `planning` -> `planned` / `awaiting_confirmation` -> `applying` -> `applied` (plus terminals `planned_and_finished`, `errored`, `cancelled`, `discarded`).
- **One Execution Per Run, One Container Per Phase:**
  1. `AcquireSemaphore` — atomic DynamoDB `ADD holders` with `size(holders) < cap` (default 25, protecting account vCPU quota), retrying every 15s up to 240 times.
  2. `Plan` — `ecs:runTask.waitForTaskToken` with heartbeat + total timeout budgets.
  3. `PlanOutcome` — `plan_only == true` or zero `add`/`change`/`destroy` skips directly to `MarkPlannedAndFinished`.
  4. `AwaitConfirmation` — `sqs:sendMessage.waitForTaskToken` drops the confirmation task token onto an SQS queue (since Step Functions DynamoDB integrations cannot pass `$$.Task.Token`), where a consumer conditionally saves it on the run row (or immediately auto-confirms if `auto_apply` is still enabled).
  5. `Apply` — launches a separate Fargate task with the apply task definition (unrestricted session policy).
  6. `ReleaseSemaphore` on every normal, discard (`RunDiscarded`), timeout, and failure path—with conditional DynamoDB `MarkErrored` guards so an unwinding execution never overwrites a terminal status (`cancelled`/`discarded`) written first by the API.
- **Orphan Task Cleanup on Timeout:** When `States.HeartbeatTimeout` or `States.Timeout` fires, `FindRunnerTask` reads `runner_task_id` off the run row and explicitly calls `ecs:stopTask` before erroring the run.
- **Saved Plan & Workdir Carry:**
  - `terraform plan -out=saved.tfplan` parks the saved plan while releasing the workspace queue (`queued_behind`); if a subsequent run applies and advances state, the parked saved plan is automatically marked discarded (`409 SAVED_PLAN_STALE`).
  - Plans with changes archive the working directory (`workdir`, stripping `.terraform` providers, backend override, plan, and runner tfvars) and restore it into the separate apply container so plan-time generated files survive between isolated phase containers.

### 4. Log Streaming & `go-tfe` Framing
Implemented in [`backend/app/domains/runs/tfe_runs.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/runs/tfe_runs.py):
- **Live -> Archived Seamless Handoff:** Running phases stream line-by-line to CloudWatch Logs (`<run_id>/<phase>`); on completion, the runner uploads the exact same redacted transcript to S3 (`runs/<run_id>/<phase>.log`). Both produce byte-identical streams so `go-tfe`'s byte `offset` stays valid across the handoff.
- **Critical `go-tfe` Framing Details:**
  - Prepends `STX` (`0x02`) at byte 0 and appends `ETX` (`0x03`) *only* when the phase is done (`phase_done`).
  - Prepends a **3-line `APPLY_LOG_PREAMBLE`** to apply logs because Terraform's cloud backend unconditionally skips the first 3 lines of every apply log (expecting HCP's version banner).
  - **Confirmation-Token Race Guard:** `plan_status()` reports `"running"` (and `run_status()` reports `"planning"`) even after the plan container exits, *until* the confirmation task token has landed on the run row—otherwise the CLI polls `planned`, sees `is-confirmable: false`, and exits without prompting!
  - **Path-Embedded HMAC Log URL:** Signs `phase_id:expires` (12-hour TTL, HKDF-derived key) in the URL path `/api/v2/plans/{plan_id}/logs/{token}` because `go-tfe` strips `Authorization` headers and rewrites query params to `?offset=&limit=` on every poll.

### 5. Runner Security, Identity Exchange & Credential Rotation
- **Zero Secrets in Step Functions History:** The runner receives *no* bearer token in container overrides. At boot, it signs an AWS STS `GetCallerIdentity` request with `x-webbpulse-run-id` and exchanges it at `POST /api/v1/runs/{id}/runner-token` (`runner_tokens.py`), which replays it to STS and verifies via `ecs:DescribeTasks` that a running task matches `RUN_ID` and `PHASE`.
- **Zero Ambient Storage Credentials:** The runner task role holds *no* S3 or STS `AssumeRole` permissions—only CloudWatch Logs write. Every config tarball download, plan upload, workdir upload, and log upload uses 1-hour presigned S3 URLs returned in `GET /api/v1/runs/{id}/bundle` (the only endpoint returning decrypted sensitive variables).
- **Phase-Scoped Cloud Credentials + Live Rotation:**
  - Plan phase gets `ReadOnlyAccess` + an inline session policy (`plan_secret_arns` + `plan_assume_role_arns` with `aws:ResourceOrgID`); speculative PR plans with no allowlist get *zero* secret reads.
  - Exposes `TF_VAR_webbpulse_run_phase` (recommending Terraform 1.10+ `ephemeral = true` variables so the saved plan doesn't freeze `"plan"` into the apply!).
  - `runner/app/refresher.py` rewrites `credential_process` files 10 minutes before the 1-hour chained-role expiry so multi-hour applies never fail mid-run.
- **HCL Variable Injection Defense:** [`backend/app/common/workspaces/hcl.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/common/workspaces/hcl.py) implements a zero-dependency HCL expression scanner (strings, heredocs, comments, interpolations) to safely write `zz_webbpulse.auto.tfvars` (`key = (<value>)`). Sensitive variables are AES-256-GCM sealed with HKDF keys bound to `(workspace_id, key)`.

### 6. Auth, Keys, VCS Webhooks & OIDC Workload Identity
- **Auth & Dynamic Scope Intersection:** Users authenticate via JWT (with 15-minute step-up MFA for sensitive writes like minting keys, `terraform login`, or enabling `auto_apply`); CI/CLI uses `wpk_` keys (SHA-256 hashed). On *every* request, a key's stored scopes are intersected with its owner's current scopes (`users` table), so demoting/disabling a user immediately revokes their keys' privileges. API keys cannot mint new API keys (`API_KEY_ACTOR_FORBIDDEN`).
- **GitHub App Webhooks & Idempotent Ingest:** Drops deliveries older than 3 days (`MAX_DELIVERY_AGE`), deduplicates by delivery ID, derives `config_version_id` and `run_id` deterministically from `(upload_id, workspace_id)`, waits for GitHub's PR merge commit while reporting Check Runs on the PR head SHA, and creates fresh checks on confirmation (because GitHub never reopens completed Check Runs).
- **Fast Zero-Dependency OIDC Issuer ([`terraform/oidc_issuer/handler.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/terraform/oidc_issuer/handler.py) & [`runner/app/workload_identity.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/runner/app/workload_identity.py)):**
  - Publishes `/.well-known/openid-configuration` and `/.well-known/jwks.json` from stdlib-only Python Lambda using public keys baked into `SIGNING_KEYS` at deploy time (zero AWS SDK/KMS calls at request time—fixing a real 6-second cold-start timeout where Microsoft Entra abandons JWKS fetches after ~5s!).
  - Writes GCP (`GOOGLE_APPLICATION_CREDENTIALS` `external_account` JSON pointing to token file) and Azure (`ARM_USE_OIDC=true`, `ARM_OIDC_TOKEN_FILE_PATH`, `ARM_CLIENT_ID`) tokens to owner-only files outside the working directory so `refresher.py` can rotate them seamlessly.

---

## Limitations & What to Avoid

1. **Restrictive Non-Commercial License (Hard Blocker for Reuse):** Licensed under **PolyForm Strict License 1.0.0**—prohibits commercial use, modification, and distribution. We can study its public architectural ideas, but **must never copy code or test files** verbatim.
2. **Missing Required Enterprise Features:**
   - **No Granular Per-Project / Per-Workspace RBAC:** Only two user tiers exist (`is_admin` = all scopes; non-admin = read-only scopes), plus per-key scope narrowing. Projects exist for grouping/tagging, not RBAC inheritance.
   - **No Variable Sets:** Only workspace-level variables exist (`variables` DynamoDB table keyed by `workspace_id`, `key`).
   - **No Run Triggers:** No workspace-to-workspace dependency cascading.
   - **No Drift Detection or Scheduled Runs:** No cron/scheduled plan runs or drift state tracking.
   - **No Local Execution Mode or CLI Workspace Creation:** Hardcodes `execution-mode: "remote"`, `operations: true`, no workspace tags (`tag-names: []`), and explicitly rejects `POST /api/v2/organizations/{org}/workspaces` with `422` directing users to the UI.
   - **No `hashicorp/tfe` Management Parity:** Management automation uses WebbPulse's own `/api/v1` + private provider + custom `wp-tf` CLI.
3. **Deep AWS + Private Internal Package Coupling:** Depends on private CodeArtifact packages (`webbpulse`, `@webbpulse/*`, `terraform-aws-platform-modules`) and AWS-specific primitives (Lambda Web Adapter, Step Functions ASL, ECS Task Overrides, STS `GetCallerIdentity` replay, S3 KMS).
4. **Workspace Deletion & Queue Constraints:** Global semaphore is an abuse cap (not a fair priority queue—applies do not out-prioritize plans globally), and parked saved plans continue holding a global semaphore slot (`CLAUDE.md` L159-160).

---

## TFC API & CLI Compatibility Details

### Service Discovery (`/.well-known/terraform.json`)
Emitted as a static build asset on the SPA host by [`frontend/vite.config.ts`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/frontend/vite.config.ts#L13-L38) (explicitly whitelisted past the access gate in `terraform/frontend.tf`):
```json
{
  "login.v1": {
    "client": "terraform-cli",
    "grant_types": ["authz_code"],
    "authz": "/oauth/authorize",
    "token": "https://api.<host>/v1/oauth/token",
    "ports": [10000, 10010]
  },
  "modules.v1": "https://api.<host>/v1/modules/",
  "providers.v1": "https://api.<host>/v1/providers/",
  "tfe.v2": "https://api.<host>/api/v2/"
}
```
Notice how `login.v1.authz` is a relative path resolved against the SPA host (where the user already has a browser session) while `token`, `tfe.v2`, `modules.v1`, and `providers.v1` point to the API host!

### `terraform login` Implementation ([`terraform_login_router.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/workspaces/terraform_login_router.py))
- SPA approve page calls `POST /api/v1/oauth/authorizations` (requires interactive session + recent step-up auth; refuses API keys), returning loopback redirect with `code` + `state`.
- CLI exchanges at `POST /v1/oauth/token` (unauthenticated form-encoded body, max 8 KiB, reads `client_id` from *either* HTTP Basic auth or form body because Go's `oauth2` client tries Basic first and falls back to body!). Validates PKCE S256 verifier and mints a `wpk_` key carrying `STANDARD_SCOPES + state:download + state:write` (capped by user's scopes).

### Implemented `/api/v2/*` Endpoints
Split across [`workspaces/tfe_router.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/workspaces/tfe_router.py), [`workspaces/tfe_state_router.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/workspaces/tfe_state_router.py), and [`runs/tfe_router.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/app/domains/runs/tfe_router.py):
- **Handshake & Org:** `GET /api/v2/ping` (`204 No Content`, `TFP-API-Version: 2.6`, deliberately omitting `TFP-AppName`), `GET /api/v2/organizations/{org}/entitlement-set`, `GET /api/v2/organizations/{org}/runs/queue`, `GET /api/v2/organizations/{org}/capacity`.
- **Workspaces & Vars:** `GET /api/v2/organizations/{org}/workspaces/{name}`, `GET /api/v2/organizations/{org}/workspaces` (`search[name]`), `POST /api/v2/organizations/{org}/workspaces` (returns helpful `422`), `GET /api/v2/workspaces/{id}`, `GET /api/v2/workspaces/{id}/all-vars`.
- **Locks:** `POST /api/v2/workspaces/{id}/actions/lock`, `/unlock`, `/force-unlock` (exact `go-tfe` error wording).
- **Config Versions:** `POST /api/v2/workspaces/{id}/configuration-versions` (returns presigned S3 PUT signing *only* the host—no `Content-Type` or `Content-Length`—because `go-tfe` uploads bare `application/octet-stream`; enforces 250 MB ceiling when CLI polls `GET /api/v2/configuration-versions/{id}`).
- **Runs, Plans, Applies, Logs:** `POST /api/v2/runs`, `GET /api/v2/runs/{id}?include=workspace,plan,apply`, `GET /api/v2/workspaces/{id}/runs` (`search[commit]`, `filter[status]`, `filter[operation]`), `GET /api/v2/runs/{id}/run-events`, `POST /api/v2/runs/{id}/actions/{apply,discard,cancel}`, `GET /api/v2/plans/{id}`, `GET /api/v2/applies/{id}`, `GET /api/v2/plans/{id}/logs/{token}`, `GET /api/v2/applies/{id}/logs/{token}`.
- **State Versions & Outputs:** `GET /api/v2/workspaces/{id}/current-state-version`, `GET /api/v2/state-versions/{id}`, `GET /api/v2/state-versions/{id}/download` (`307` -> 60s presigned S3 GET), `GET /api/v2/workspaces/{id}/current-state-version-outputs` (returns *all* outputs on page 1 because the CLI only reads page 1!), `GET /api/v2/state-version-outputs/{id}` (reveals sensitive value + audits as state download), `POST /api/v2/workspaces/{id}/state-versions` (inline base64 state; returns specific 422 wording if `state` omitted so `go-tfe` falls back to inline upload).

---

## Integration & E2E Test Suites

WebbPulse has an extraordinarily disciplined, layered test architecture across unit/domain tests, runner tests, and live staging E2E tests:

| Suite / Path | Mechanics | What It Covers | Real `terraform` CLI / `go-tfe`? |
| --- | --- | --- | --- |
| [`backend/e2e/test_cloud_block.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_cloud_block.py) (398 lines) + [`terraform_cli.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/terraform_cli.py) | Pytest against live staging; downloads SHA256-pinned stock `terraform` CLI (`runner/versions.env`); uses built-in `terraform_data` resource (zero provider downloads, zero cloud cost!). | Full `cloud {}` workflow: `init`, `apply -auto-approve -var`, `state show`, speculative `plan -target -replace`, `apply -replace`, `plan -out=saved.tfplan` + `apply saved.tfplan` + double-apply rejection, **stale saved plan rejection** after overtaking apply, `state mv`, `state rm`, stale lock + `force-unlock`, `import`, `apply -destroy`, missing workspace UX, plus asserting zero `Failed to retrieve` / `Error:` noise from stubbed run stages! | **Yes — real stock `terraform` CLI binary.** |
| [`backend/e2e/test_terraform_login.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_terraform_login.py) (248 lines) | Pytest + `httpx` headless OAuth PKCE simulation against staging | Verifies `/.well-known/terraform.json`, step-up approval at `/api/v1/oauth/authorizations`, PKCE exchange at `/v1/oauth/token`, single-use code enforcement, and planning with the minted key. | **Yes** (simulates CLI OAuth + uses token against live API). |
| [`backend/e2e/test_workload_identity.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_workload_identity.py) + `e2e/workload_identity/` | Runs a real remote plan with `TFC_GCP_*` and `TFC_AZURE_*` env vars whose `external` data source runs `verify.py` *inside the container* | Verifies RS256 signatures and claims of both GCP and Azure OIDC tokens directly against the live `/.well-known/openid-configuration` + `/.well-known/jwks.json`—without calling external clouds or ever printing tokens into logs! | **Yes — real remote Terraform plan.** |
| Other `backend/e2e/test_*.py` (`test_vcs_reports.py`, `test_workdir_carry.py`, `test_plan_assume_roles.py`, `test_forged_report.py`, `test_registry*.py`, `test_product_flows.py`, `test_notifications.py`, `test_aws_connect.py`) | Pytest (`-n auto --dist loadgroup`) against staging & read-only prod smoke ([`.github/workflows/e2e.yml`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/.github/workflows/e2e.yml)) | GitHub App PR checks/re-checks, plan-to-apply workdir carry, plan read-only vs apply write role assumption, forged phase-result rejection, module/provider registry, notifications. | **Yes — real Fargate runs.** |
| [`backend/tests/`](https://github.com/WebbPulse/WebbPulse-Terraform/tree/main/backend/tests) (`tests/domains/runs/test_tfe_runs.py`, `tests/domains/workspaces/test_tfe_*.py`, `test_hcl.py`, `test_remote_state_sharing.py`, `test_entrypoints.py`) | Pytest + **moto** in-memory AWS emulation (fast, zero cloud deps) | Full HTTP/JSON:API contract tests for `/api/v2/*`, state locking races, HCL injection fuzzing, token/scope revocation, domain isolation invariants. | **No** (FastAPI TestClient + moto). |
| [`runner/tests/`](https://github.com/WebbPulse/WebbPulse-Terraform/tree/main/runner/tests) (12 files) | Pytest (pyright `strict`) | Credential file permissions, token refresher, log redaction, heartbeat, workdir pack/unpack path-traversal rejection, workload identity file generation. | Unit tests of runner wrapper. |

### How We Can Use These Testing Ideas (Clean-Room Only!)
Because WebbPulse is **PolyForm Strict 1.0.0**, we **must not copy code**, but we should write our own clean-room TypeScript/Playwright/Vitest equivalents of its three smartest E2E patterns:
1. **Zero-provider, zero-cost `terraform_data` CLI E2E test** exercising the complete `cloud {}` command matrix (`init`, `-var`, `-target`, `-replace`, `plan -out` + double-apply + stale saved plan, `state show/mv/rm`, lock + `force-unlock`, `import`, `-destroy`) and asserting zero `Failed to retrieve` / `Error:` stage-stub noise.
2. **In-container OIDC self-verification test** using a `terraform` `external` data source (or small script) during a real Cloudflare Container plan to validate the minted JWT's RS256 signature and claims against our Worker's `/.well-known/jwks.json` with zero external cloud dependencies and zero token leakage into logs.
3. **Architecture invariant tests** verifying single-file/handler wiring, scope intersection on every request, and HCL variable injection safety.

---

## Concrete Takeaways for Our Service

1. **Map WebbPulse's Serverless Blueprint Directly onto Cloudflare Primitives:**
   - AWS Step Functions (`run.asl.json`) -> **Cloudflare Workflows** (one Workflow instance per run: acquire workspace/concurrency slot -> launch Plan Container -> `step.waitForEvent("confirm")` -> launch Apply Container -> release slot, with deterministic cleanup on timeout/cancel/discard).
   - AWS ECS Fargate (1 task per phase) -> **Cloudflare Containers** (isolated container per plan and per apply phase, carrying a scrubbed `workdir` tarball via R2 between phases so plan-time generated files survive).
   - DynamoDB per-workspace serialization + S3 `.tflock` -> **One Durable Object per Workspace** (SQLite-backed DO serializes workspace locks, run queues, and state version metadata atomically with zero lock-drift races; **R2** stores versioned state blobs, config tarballs, saved plans, workdirs, and archived logs).
   - AWS Lambda OIDC JWKS -> **Cloudflare Worker** serving `/.well-known/openid-configuration` and `/.well-known/jwks.json` directly from cached public JWKs (sub-5ms response globally—immune to Entra's 5s JWKS timeout!), signing run JWTs via WebCrypto RS256 keys stored in **Cloudflare Secrets Store**.
2. **Adopt Every `go-tfe` / Terraform CLI Wire Quirk WebbPulse Uncovered:**
   - `TFP-API-Version: 2.6` on `204 /api/v2/ping` (omit `TFP-AppName`).
   - Return `307` redirect (`Cache-Control: no-store`) from `/api/v2/state-versions/{id}/download` to a short-lived presigned R2 URL so Go strips the bearer token automatically.
   - Sign configuration version upload URLs with *no* signed `Content-Type`/`Content-Length` (or proxy through a Worker with HMAC path/query token) because `go-tfe` uploads bare `application/octet-stream` without auth.
   - Frame logs with `STX` (`0x02`) / `ETX` (`0x03`), prepend 3 preamble lines to apply logs, embed HMAC tokens in the log URL *path* (not query string, because `go-tfe` overwrites query params with `?offset=&limit=`), and keep `plan.status = "running"` until the run is genuinely confirmable in Cloudflare Workflows!
   - Return all current state outputs on page 1 of `current-state-version-outputs` (the CLI only reads page 1).
   - Accept `client_id` from *both* HTTP Basic auth and form body on `/v1/oauth/token` for `terraform login`.
   - Support `ephemeral = true` run-phase variables (`TF_VAR_*_run_phase`) and periodic credential file refresh inside the Container for long applies.
3. **Adopt Zero-Ambient-Secret Container Execution:** Never give Cloudflare Containers R2 credentials or broad API keys; hand each phase a scoped short-lived run token (validated against active run+phase in the Workspace DO) that exchanges for presigned R2 URLs + decrypted variables bundle, and never write tokens into Workflow inputs/logs.
4. **Close WebbPulse's Gaps:** Add full **Projects + per-project/workspace RBAC** (bridged to **Cloudflare Access** identities), **Variable Sets**, **Run Triggers**, **Drift Detection & Scheduled Runs** (via DO Alarms / Cron Triggers), and broader `/api/v2/*` coverage for the `hashicorp/tfe` provider.

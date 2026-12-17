# Product Requirements Document — v1.0

**Product:** Self-Hosted Single-Organization Terraform Cloud Alternative on Cloudflare (`tfclone`, working name)  
**Target Release:** v1.0  
**Last Updated:** December 16, 2026  

---

## 1. Executive Summary & Product Vision

We are building a self-hosted, single-organization Terraform Cloud alternative powered entirely by Cloudflare serverless primitives (`workerd`, Workers, Durable Objects with SQLite, D1, R2, Cloudflare Workflows, Cloudflare Containers, Cloudflare Secrets Store, and Cloudflare Access).

The product delivers two non-negotiable guarantees:
1. **Drop-in Terraform CLI & `hashicorp/tfe` Compatibility:** Engineers point stock HashiCorp Terraform (`>1.17`) at our hostname via a standard `cloud {}` block, authenticate with `terraform login`, and execute local or remote plans, applies, state operations, and VCS-triggered runs—with zero custom CLI wrappers.
2. **Self-Hosted, Terraform-Bootstrapped, High-Security Operation:** The entire platform—Cloudflare infrastructure, Access rules, encryption keys, projects, teams, workspaces, OIDC providers, and GitHub bindings—is declaratively configured in a `bootstrap` Terraform repository. Day-0 runs locally with a `cf` CLI API token, then flips its `cloud {}` backend into the running service so day-2 platform changes flow through GitHub PRs like any other workspace. Because encrypted state always lives in R2, break-glass recovery from local credentials remains permanently possible even in a total control-plane lockout.

---

## 2. Target Users & Personas

Single organization (no multi-tenant billing, signup funnels, or SaaS metering):
- **Platform / Infrastructure Admin (Org Owner):** Bootstraps the service via Terraform, configures Cloudflare Access groups, GitHub webhooks, OIDC trust policies, encryption root keys, and operator CLI break-glass recovery procedures.
- **Project Lead / Tech Lead:** Owns a Project (e.g., `core-networking`, `payments`), manages project-scoped Variable Sets, Run Triggers, Drift schedules, and approves production applies.
- **Application / Product Engineer:** Opens GitHub PRs to trigger speculative plans, runs local `terraform plan` via `cloud {}`, inspects streaming plan logs and resource diffs in the UI, and applies to non-production environments.
- **Automation / CI Identity:** GitHub Actions or internal automation using scoped Team/Org API tokens to read outputs (`tfe_outputs`), trigger runs, or manage workspaces via `hashicorp/tfe`.

---

## 3. Scope Cutline: v1.0 vs. Post-1.0

| Capability Area | **In Scope (v1.0)** | **Deferred (Post-1.0)** |
| --- | --- | --- |
| **IaC Engine** | Stock HashiCorp Terraform `>1.17` (pinned per workspace; resolved and SHA-256 + signature verified on startup by a single lean runner image, with optional R2 binary cache) | OpenTofu support (`tofu`), legacy Terraform `<1.17` |
| **TFC API & CLI** | `/.well-known/terraform.json` (`tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, `login.v1`), `cloud {}` remote & local execution, `terraform login` PKCE, `hashicorp/tfe` provider compatibility for all 1.0 resources | Private Module Registry (`modules.v1`), Private Provider Registry (`providers.v1`), No-Code modules |
| **Organization Model** | Single organization with Projects, Workspaces, Tags, Execution Modes (`remote`, `local`), Working Directories, Auto-Apply | Multi-org tenancy, billing, subscription tiers |
| **Runs & Execution** | Queued FIFO per-workspace runs, concurrent speculative plans, streaming live logs (`RunLogDO` + R2), human confirmation gate, discard/cancel/force-cancel, Run Triggers (DAG-validated, state-delta guarded) | Self-hosted external Agent Pools *(runner interface is abstracted in 1.0 so external providers plug in cleanly later)* |
| **Runners** | Single lean ephemeral **Cloudflare Container** image (`linux/amd64`, scale-to-zero, destroyed after each phase) that installs the workspace's pinned Terraform `>1.17` binary on startup (SHA-256 + signature verified, optional R2 cache) behind a clean `RunnerProvider` abstraction | Kubernetes / ECS / Fly / external self-hosted agents |
| **State & Recovery** | Encrypted versioned state in **R2** (64 KiB chunked AES-256-GCM + Secrets Store KEK), serialized locking & `serial`/`lineage` CAS in `WorkspaceDO`, redacted server-side state diff, non-destructive rollback, refused-state recovery staging, cross-workspace outputs (`tfe_outputs`) | Pluggable S3/GCS/Azure Blob state storage backends |
| **Variables** | Workspace variables (`terraform` & `env`, HCL, write-only `sensitive` encrypted at rest), Global/Project/Workspace **Variable Sets** with deterministic precedence | Ephemeral external vault secret injection beyond OIDC |
| **Drift & Schedules** | Scheduled drift detection (`-refresh-only`) and scheduled runs via Cloudflare Workflow schedules, drift health dashboard, auto-pause after N consecutive failures | Automatic self-healing auto-remediation apply without approval |
| **VCS / GitHub** | Inbound GitHub webhooks (HMAC verified), speculative plans on PR open/update, GitHub Commit Status Checks & PR plan summary comments, configurable auto-apply on merge to default branch, path/working-directory filters | GitLab, Bitbucket, Azure DevOps, `/plan` & `/apply` PR comment-ops |
| **Policy & Hooks** | *Deferred* | OPA / Sentinel Policy Sets, Run Tasks, pre/post-plan webhooks, Cost Estimation |
| **Auth & RBAC** | **Cloudflare Access** as sole Web UI & `terraform login` SSO provider; granular **3-tier RBAC** (Org Role -> Teams -> Project Access -> Workspace Access); User, Team & Org API tokens | Multiple IdPs, built-in password auth, SAML SP without Access |
| **OIDC / Credentials** | Self-hosted TFC Workload Identity OIDC Issuer (`TFC_WORKLOAD_IDENTITY_TOKEN`) + Cloudflare Federated Credentials / OIDC Tokens; extensible provider templates for **AWS, GCP, Anthropic, OpenAI, and custom OIDC providers** | Built-in static cloud credential broker |
| **Security & Crypto** | Hybrid Post-Quantum (`X-Wing`: `ML-KEM-768 + X25519`) envelope encryption for Secrets & per-object R2 native SSE-C state keys using a single active Secrets Store root key (`PQ_KEK_PRIV_V1`) with `pq_kek_id` column schema-ready, structured Audit Log | Automated Secrets Store KEK / Hybrid PQ key rotation (`KeyRotationWorkflow` + rotation UI — **v1.1**), External HSM/BYOK KMS adapters |
| **Bootstrap & Recovery** | Terraform `bootstrap` module + helper CLI: local apply w/ `cf` CLI token -> flip `cloud {}` backend & migrate state -> GitOps self-management + R2 break-glass state recovery CLI | GUI-only setup wizard |

---

## 4. Detailed Feature Specifications (v1.0)

### 4.1 Native Terraform CLI (`cloud {}`) & `hashicorp/tfe` Compatibility
- **Service Discovery:** `GET /.well-known/terraform.json` advertises `tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, and `login.v1` (OAuth 2.0 + PKCE).
- **CLI Commands Supported:**
  - `terraform login <hostname>` (opens browser -> Cloudflare Access SSO -> PKCE authorization screen -> loopback token handoff).
  - `terraform init` (including `-migrate-state`, workspace tags, uppercase key/value tag matching from Terraform 1.16+).
  - `terraform plan` (speculative, normal, `-out`, `-target`, `-replace`, `-refresh-only`, `-destroy`, `-var`, `-minimal-refresh` from 1.17+).
  - `terraform apply` (interactive confirmation in terminal OR web UI approval; saved-plan apply & stale-plan rejection).
  - `terraform destroy`, `terraform output`, `terraform import`.
  - `terraform state list | show | pull | push | mv | rm` and `terraform force-unlock <lock-id>`.
  - `terraform workspace list | select | new`.
- **Official Provider (`hashicorp/tfe`):** Full CRUD support for `tfe_project`, `tfe_workspace`, `tfe_workspace_settings`, `tfe_variable`, `tfe_variable_set`, `tfe_workspace_variable_set`, `tfe_project_variable_set`, `tfe_run_trigger`, `tfe_team`, `tfe_team_access`, `tfe_team_project_access`, `tfe_team_token`, `tfe_organization_token`, and `data.tfe_outputs` / `ephemeral.tfe_outputs`.

### 4.2 Organization, Projects & Workspaces
- **Single Organization:** Named in `bootstrap` config; all resources belong to this organization.
- **Projects:** Logical grouping of workspaces (e.g., `platform-bootstrap`, `core-networking`, `data-platform`, `product-api`). Projects are the primary boundary for RBAC grants and Variable Set scoping.
- **Project & Workspace Management Policy:** Projects and Workspaces can be created, edited, and moved either **declaratively in Terraform** (`platform-bootstrap` / per-project Workspace Factories via `hashicorp/tfe`) **OR interactively via the Web UI / `/api/v2/*` API**. Neither path is locked out; when a Project or Workspace is owned by Terraform, the UI displays a clear **`"IaC-Managed"`** indicator to signal declarative ownership and discourage accidental manual drift.
- **Workspaces:**
  - Attributes: name, description, project, tags, Terraform version (`>1.17`, e.g., `1.17.2`, `1.18.0` — dynamically installed & SHA-256/signature verified at container startup with zero image rebuilds or `cf deploy` required for new Terraform releases), execution mode (`remote` | `local`), auto-apply (`true` | `false`), speculative plans enabled, working directory, trigger prefixes, VCS repo/branch binding, queue-all-runs, allow-destroy-plan, structured run output, remote state sharing (all / specific workspaces / none).
  - Lock State: manual lock with reason, run-acquired automatic lock, audited unlock & force-unlock.
  - IaC-Managed Indicator: workspaces, projects, and teams managed declaratively by Terraform display a clear `"IaC-Managed"` badge in the UI.

### 4.3 Runs, Streaming Console, Approvals & Run Triggers
- **Run Lifecycle State Machine:**
  `pending` -> `plan_queued` -> `planning` -> `planned` -> (`planned_and_finished` | `confirmed` -> `apply_queued` -> `applying` -> `applied`) + terminal error/cancel states (`errored`, `discarded`, `canceled`, `force_canceled`).
- **Concurrency & Queueing:**
  - Mutating runs (`plan + apply`, `destroy`) execute strictly FIFO per workspace (at most one active mutating run holds the workspace lock).
  - **Speculative plans** (PR plans, CLI `terraform plan` without apply) bypass the mutating queue and run concurrently against the latest committed state without holding the workspace write lock.
- **Live Streaming Plan & Apply Logs:**
  - Real-time chunked streaming in Web UI via `RunLogDO` WebSocket (resumable with sequence cursors) and in Terraform CLI via `log-read-url` (`STX`/`ETX` framed).
  - Structured resource change summary (`+N add`, `~N change`, `-N destroy`, `±N replace`) parsed from Terraform's JSON plan output alongside raw ANSI console logs, search, jump-to-error, and archived R2 byte-range scrolling.
- **Approval Gate:**
  - Runs requiring confirmation pause durably in Cloudflare Workflows (`waitForEvent`, configurable timeout up to 30 days) with zero compute billed while waiting.
  - Users with workspace `apply` permission can **Confirm & Apply** (with optional/required comment) or **Discard** from either Web UI or Terraform CLI.
  - **Cancel** sends graceful interrupt; **Force Cancel** explicitly destroys the container, terminates the Workflow instance, and releases the workspace lock.
- **Run Triggers:**
  - Connect upstream source workspaces to downstream target workspaces.
  - Cycle detection enforced via DAG validation on creation (including disabled edges).
  - Triggers fire only when an upstream `apply` succeeds **and** produces a state delta (new serial/MD5), preventing unnecessary cascading no-op runs.

### 4.4 State Management, Encryption & Recovery
- **Encrypted R2 Storage:** Every state version is stored as an immutable, write-once object in R2 encrypted via 64 KiB streaming chunked AES-256-GCM with a unique per-object 256-bit DEK wrapped by the active Cloudflare Secrets Store KEK, bound with AAD (`state:<workspaceId>:<stateVersionId>`).
- **Monotonicity & Locking:** All state commits pass through `WorkspaceDO` single-threaded `transactionSync()`, enforcing lock ownership, `lineage` match, and strictly monotonic `serial`.
- **State Explorer & Redacted Diffs:**
  - Browse state version history (serial, lineage, encryption KEK version, SHA-256 digest, originating run, outputs).
  - Compare any two state versions via a **server-computed redacted diff** (sensitive values and full raw secrets are never shipped to the browser).
- **Recovery Capabilities:**
  - **Non-Destructive Rollback:** Restore any prior state version by creating a new state version (`serial = current_max + 1`) with full audit trail.
  - **Interrupted-Run Recovery:** If a runner crashes mid-apply or a write is refused due to lock/serial mismatch, any recovered/refused state artifact is staged safely for operator inspection and manual reconciliation rather than silently discarded.

### 4.5 Variables & Variable Sets
- **Categories:** `terraform` (tfvars, supporting plain string or HCL) and `env` (injected into runner container environment).
- **Sensitive Variables:** Write-only once saved; encrypted at rest with envelope encryption (DEK wrapped by Secrets Store KEK) and AAD bound to variable + workspace/set ID. Plaintext is never returned via API or rendered in UI; redacted in runner log streams.
- **Variable Sets:** Reusable variable collections scoped to **Global (all workspaces)**, **Selected Projects**, or **Selected Workspaces**.
- **Deterministic Precedence & UI Inspector:**
  `Global Variable Set` < `Project Variable Set` < `Workspace-assigned Variable Set` < `Workspace Variable` < `Run-specific CLI -var`. The UI displays an **Effective Variables** view showing exactly where each value originates and which overrides won.

### 4.6 Drift Detection & Scheduled Runs
- **Schedules:** Configured per workspace using standard cron expressions (backed by Cloudflare Workflow native `schedules`).
  - **Drift Check Schedule:** Runs `terraform plan -refresh-only` against the latest committed state + repo HEAD without acquiring a destructive write lock.
  - **Scheduled Run:** Runs standard `plan` (and optional auto-apply if explicitly enabled for that schedule).
- **Drift Rules (informed by Terrakube):**
  - Drift status (`healthy`, `drifted`, `errored`, `unknown`) is updated only from non-destroy checks/runs.
  - Failed runs do **not** erase a known `drifted` status.
  - Schedules auto-pause after N consecutive failures (default 5) to prevent runaway container burn, surfacing a prominent banner in the Drift Dashboard.
- **Drift Dashboard:** Org-wide view of drifted resources across all projects, with one-click "Inspect Drift Plan" and "Queue Remediation Run".

### 4.7 GitHub Inbound Webhooks & VCS Flows
- **Inbound Webhooks:** Verified strictly on ingress via constant-time HMAC-SHA256 (`X-Hub-Signature-256`) stored encrypted in D1/Secrets Store.
- **Simplified Webhook Delivery Log:** User-facing API/UI webhook delivery records stay intentionally lean: **timestamp**, **repo/event**, **matched workspace**, **triggered run**, **status**, and **latency**. Signature digests, delivery IDs, and changed-file lists are **not** stored or exposed in the Web UI delivery log (HMAC verification and delivery deduplication remain strictly internal ingress safeguards).
- **Pull Request Flow:**
  - `pull_request` (`opened`, `synchronize`, `reopened`) triggers speculative plans for every workspace bound to that repo whose branch/path filters match the changed files.
  - Posts live **GitHub Commit Status Checks** (`pending` -> `success` / `failure`) with deep links to the Run Detail page, plus an updated PR summary comment showing `+add / ~change / -destroy` per affected workspace.
- **Default Branch Merge Flow:**
  - `push` to the workspace's configured branch (e.g., `main`) queues a normal run.
  - If the workspace has `auto_apply = true`, clean non-empty plans proceed straight to apply; otherwise, the run pauses at the Confirmation Gate.

### 4.8 Identity, Granular RBAC, OIDC & Security
- **Web UI & CLI Authentication:**
  - **Cloudflare Access** is the sole SSO provider in v1.0. Every authenticated UI request and `/oauth/authorize` request cryptographically verifies `Cf-Access-Jwt-Assertion` against Cloudflare Access JWKS (`cdn-cgi/access/certs`).
  - Access Groups map cleanly to Organization Teams.
  - Path-scoped Access Bypass rules allow `/.well-known/*`, `/oauth/token`, `/api/v2/*`, and `/webhooks/github` to authenticate via Bearer API tokens or webhook HMAC signatures without HTML login redirects.
- **Granular RBAC (Presented Simply as `Projects & Permissions`):**
  - Internally resolves permissions across Organization Roles (`Owner`, `Admin`, `Member`), Team -> Project Access (`Read`, `Write`, `Maintain`, `Admin`, or custom granular flags), and Team -> Workspace Access overrides. In the Web UI, this section is presented cleanly as **`Projects & Permissions`** (`Permissions`) without exposing "Tier 1 / Tier 2 / Tier 3" implementation jargon.
  - **Strict `401` vs `403` & Server-Side Filtering:** Real-time sync streams and REST endpoints never emit unauthorized workspace/project records; revoking access immediately pushes delete tombstones to open browser sessions.
- **Flexible OIDC / Workload Identity:**
  - **Self-Hosted TFC OIDC Issuer:** Serves `/.well-known/openid-configuration` and `/.well-known/jwks.json` (static/cached with explicit `kid`), minting short-lived RS256 `TFC_WORKLOAD_IDENTITY_TOKEN` JWTs injected into Runner Containers for each phase (`plan` vs `apply`) with standard TFC subject claims (`organization:<org>:project:<proj>:workspace:<ws>:run_phase:<plan|apply>`).
  - **Extensible Provider Templates:** First-class UI & Terraform configuration for **AWS STS**, **GCP Workload Identity Federation**, **Anthropic**, **OpenAI**, and **Custom OIDC Providers** (configurable audience, custom claims, env var name `TFC_WORKLOAD_IDENTITY_TOKEN_<TAG>`, token TTL, and optional file-path injection). The Web UI `OIDC` settings view stays focused on **Issuer/JWKS URLs and provider configurations only** (no mint-rate, key-custody, or rotation telemetry clutter).
  - **Cloudflare Federated Credentials (`federatedCredential` / `oidcToken`):** Supported at the control-plane Worker boundary where Worker-level federated identity applies.
- **Encryption Keying & Audit Log:**
  - v1.0 uses a single active Secrets Store Hybrid PQ root key slot (`PQ_KEK_PRIV_V1`) while storing `pq_kek_id` on every encrypted metadata record so automated key rotation (`KeyRotationWorkflow` and rotation UI) plugs into **Post-1.0 (v1.1)** with **zero database schema migrations or breaking changes**.
  - Append-only Audit Log recording auth events, token creation/revocation, RBAC changes, lock/force-unlock, state downloads/rollbacks, and run approvals/cancellations.

### 4.9 Day-0 Bootstrap, Self-Hosting Cutover & Break-Glass Recovery
1. **Phase 1 — Local Day-0 Bootstrap:**
   - Operator runs `cf auth login` / generates an initial Cloudflare API token via the `cf` CLI and runs a small helper (`pnpm bootstrap init` or clones the starter template) to create their org's `bootstrap/` Terraform repo declaring Cloudflare resources, Access app/policies, Secrets Store initial KEK, Worker/Container deployment, GitHub webhook config, Projects, Teams, RBAC, OIDC providers, and initial Workspaces.
   - Operator runs `terraform init && terraform apply` **locally with local state**. The module provisions Cloudflare resources, deploys the control plane, creates the initial bootstrap org/admin token, and configures the service's own `platform-bootstrap` workspace via `hashicorp/tfe`.
2. **Phase 2 — Backend Flip to Self-Hosting:**
   - Operator switches `bootstrap/backend.tf` to `cloud { hostname = "tf.acme.internal" organization = "acme" workspaces { name = "platform-bootstrap" } }` and runs `terraform init -migrate-state`.
   - The local bootstrap state is migrated into the running service's encrypted R2 state store. From this point onward, all changes to the Terraform Cloud platform itself are made via PRs to `main` in the `bootstrap` repo.
3. **Phase 3 — Break-Glass Recovery (Operator CLI / Runbook Only):**
   - Because state always lives encrypted in R2 under the Secrets Store root key, if Cloudflare Access, Workers, or the control plane is misconfigured and locks out administrators, an operator with Cloudflare credentials runs our documented break-glass recovery CLI/runbook (`pnpm recovery pull-state ...` / stock `aws s3api` SSE-C) to decrypt the latest `platform-bootstrap` state directly from R2, switch temporarily to local backend, apply the fix, and restore service. Break-glass recovery is **strictly an operator CLI/runbook procedure** and is **never** surfaced in the Web UI (the Organization `General` screen shows only simple `Local Bootstrap` vs `Cutover` status).

---

## 5. UX & Frontend Product Requirements

- **Aesthetic & Feel:** Vercel / Linear-inspired high-density developer interface (crisp monochrome surfaces, 1px hairline borders, tabular numerals, dark mode default with full light mode support, zero clutter).
- **Organization Navigation:** Left sidebar Organization section is kept minimal and scannable: `General` (simple `Local Bootstrap` vs `Cutover` status), `Projects & Permissions` (labeled `Permissions` without Tier 1/2/3 jargon), `OIDC` (Issuer/JWKS URLs + provider configs only), `API Tokens`, `Audit Log`, and `GitHub` (repos + simplified webhook log). CLI Login (`/oauth/authorize`) is a standalone consent screen (not in the sidebar), and Break-Glass recovery is CLI/runbook-only (not in the UI).
- **UI Copy Hygiene Rule:** User-facing UI copy — including navigation labels, headings, badges, status indicators, empty states, tooltips, and error messages — must **NEVER** leak internal implementation details (`TanStack`, `OrgHubDO`, `WorkspaceDO`, `D1`, `R2`, `workerd`, `KEK`, `Tier 1/2/3`, etc.). Speak exclusively in domain terms engineers expect (`Workspaces`, `Projects`, `Runs`, `State`, `Permissions`, `Live`, `Synced`, `Encrypted`).
- **Instant Local-First Reactivity:** Powered under the hood by **TanStack Start + TanStack DB** over a single multiplexed Hibernated WebSocket (`OrgHubDO`), delivering instant project/workspace filtering, cross-collection joins, optimistic lock/variable/approval actions, and live run status transitions across tabs.
- **Command-First Navigation (`⌘K`):** Global keyboard palette jumping to any Workspace, Project, Run, Variable Set, or action ("Lock workspace", "Queue plan", "Trigger drift check").
- **Streaming-Native Run Console:** Dedicated `RunDO` WebSocket + R2 byte-range virtualized log viewer capable of smoothly rendering 50,000+ lines of ANSI Terraform output without freezing the browser or bloating relational sync state.

---

## 6. v1.0 Release Acceptance Criteria (Cutover & Compatibility Gates)

v1.0 is complete when all four gates pass automatically in CI and in a live Cloudflare staging account:
1. **Upstream `hashicorp/go-tfe` Gate:** All 1.0-scoped official `go-tfe` integration tests (~70+ tests) pass unmodified against our service.
2. **Upstream `hashicorp/terraform-provider-tfe` Gate:** All 1.0-scoped `TestAccTFE*` resource/data-source acceptance tests pass against our service.
3. **Real Terraform `>1.17` E2E Gate:** Black-box CLI suite passes `login`, `init`, `plan`, `plan -out` + saved plan apply + stale plan rejection, `apply`, `destroy`, `output`, `state *`, `force-unlock`, GitHub PR speculative plan + merge auto-apply, Run Triggers, Drift check, and live OIDC JWT verification inside a Container run.
4. **Live Cutover & Break-Glass Gate:** Bootstrap a fresh Cloudflare account from local state -> flip `bootstrap` backend to `cloud {}` and verify a zero-diff plan -> apply an approved change -> interrupt a second run mid-apply -> recover state & unlock -> verify break-glass R2 state decryption -> destroy test resources cleanly.

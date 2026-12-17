# Terraform Cloud API Compatibility & Integration Test Suites

*Research catalogue · December 16, 2026*

HashiCorp does **not** publish an official public OpenAPI specification or standalone conformance test suite for the HCP Terraform / Terraform Enterprise (TFE) API v2 (its internal schema definitions are private and used only to generate official SDKs such as `go-tfe`'s Kiota-based `v2/` client). Consequently, **three upstream HashiCorp test suites**—combined with black-box Terraform CLI tests and patterns from open-source self-hosted implementations—serve as the de facto conformance suite for verifying a self-hosted TFC alternative targeting **Terraform >1.17**:

1. **[`hashicorp/go-tfe`](https://github.com/hashicorp/go-tfe)** — validates JSON:API wire contracts, headers, pagination, sideloading (`include=`), error schemas, and CRUD lifecycles across every API resource.
2. **[`hashicorp/terraform-provider-tfe`](https://github.com/hashicorp/terraform-provider-tfe)** — validates end-to-end Terraform-driven management of organizations, projects, workspaces, variables, variable sets, teams, permissions, run triggers, and outputs (directly validating our Terraform self-hosting module).
3. **[`hashicorp/terraform`](https://github.com/hashicorp/terraform) (`internal/cloud`, `internal/cloud/e2e`, `internal/command/e2etest`, `internal/command/login`)** — validates Remote Service Discovery (`/.well-known/terraform.json`), OAuth PKCE `login.v1`, `cloud {}` block workflows, remote/local run execution, log streaming, locking, state migration, and CLI state commands.

---

## 1. `hashicorp/go-tfe` Integration Test Suite

**Repository:** <https://github.com/hashicorp/go-tfe>  
**Docs:** <https://pkg.go.dev/github.com/hashicorp/go-tfe> · `TESTS.md` in repo root

### 1.1 Structure & Execution Model

`go-tfe` separates unit/mock tests (`*_test.go`) from live API integration tests (`*_integration_test.go`) co-located at the root of the repository alongside shared setup/teardown utilities in `helper_test.go`. (Note: newer versions of `go-tfe` also include a Kiota-generated `v2/` subpackage layout alongside the classic root package used by Terraform CLI and `terraform-provider-tfe`.)

Integration tests are **skipped by default** unless explicitly enabled via environment variables, and each test creates and cleans up transient organizations, workspaces, projects, and related objects via `helper_test.go` (`testClient(t)` + `t.Cleanup(...)`).

#### Driving Environment Variables

| Env Var | Purpose | Example / Notes |
| --- | --- | --- |
| `ENABLE_TFE_INTEGRATION_TESTS` | Enables `*_integration_test.go` execution (`t.Skip()` if unset/false) | `true` or `1` |
| `TFE_ADDRESS` | Full base URL of target TFC/TFE server (checked first by `DefaultConfig()`) | `https://localhost:8787` or `http://127.0.0.1:8787` |
| `TFE_HOSTNAME` | Fallback hostname if `TFE_ADDRESS` is unset (forces `https://`) | `tfc.local.test` |
| `TFE_TOKEN` | Admin/user bearer token with permissions to create/delete organizations and resources | `<api-token>` |
| `TFE_ORGANIZATION` | Optional pre-existing organization for tests scoped to an existing org | `test-org` |
| `ENABLE_BETA` | Enables integration tests covering pre-GA/beta endpoints | Omit (`false`) for 1.0 conformance |

```bash
export ENABLE_TFE_INTEGRATION_TESTS=true
export TFE_ADDRESS="https://tfc.local.test"
export TFE_TOKEN="<admin-token>"

# Run a targeted subset matching 1.0 scope
go test -v -count=1 -timeout 30m \
  -run 'Test(Organizations|Projects|Workspaces|Variables|VariableSets|Runs|Plans|Applies|ConfigurationVersions|StateVersions|RunTriggers|Teams|TeamAccess|TeamProjectAccess|OAuthClients|OrganizationTokens|TeamTokens|UserTokens|AssessmentResults)' \
  .
```

### 1.2 Scope Breakdown: 1.0 vs. Post-1.0

#### In-Scope for 1.0

| Domain | Upstream `go-tfe` Test File(s) | Primary `/api/v2` Endpoints Exercised |
| --- | --- | --- |
| **Organizations** | `organizations_integration_test.go`, `organization_memberships_integration_test.go` | `/organizations`, `/organizations/:org`, `/organizations/:org/entitlement-set`, `/organizations/:org/organization-memberships` |
| **Projects** | `projects_integration_test.go` | `/organizations/:org/projects`, `/projects/:id`, `/projects/:id/relationships/workspaces` |
| **Workspaces** | `workspaces_integration_test.go` | `/organizations/:org/workspaces`, `/organizations/:org/workspaces/:name`, `/workspaces/:id`, `/workspaces/:id/actions/{lock,unlock,force-unlock}` |
| **Variables** | `variables_integration_test.go` | `/workspaces/:id/vars`, `/workspaces/:id/vars/:var_id` |
| **Variable Sets** | `variable_sets_integration_test.go` *(and varset variable tests)* | `/organizations/:org/varsets`, `/varsets/:id`, `/varsets/:id/relationships/{workspaces,projects}`, `/varsets/:id/relationships/vars` |
| **Runs** | `runs_integration_test.go` | `/runs`, `/runs/:id`, `/workspaces/:id/runs`, `/runs/:id/actions/{apply,discard,cancel,force-cancel}` |
| **Plans** | `plans_integration_test.go` | `/plans/:id`, `/plans/:id/json-output`, `log-read-url` streaming |
| **Applies** | `applies_integration_test.go` | `/applies/:id`, `log-read-url` streaming |
| **Configuration Versions** | `configuration_versions_integration_test.go` | `/workspaces/:id/configuration-versions`, `/configuration-versions/:id`, signed `upload-url` `PUT` tarball |
| **State Versions & Outputs** | `state_versions_integration_test.go` *(incl. state version outputs)* | `/workspaces/:id/state-versions`, `/workspaces/:id/current-state-version`, `/state-versions/:id`, `/state-versions/:id/outputs`, `/state-version-outputs/:id` |
| **Run Triggers** | `run_triggers_integration_test.go` | `/workspaces/:id/run-triggers`, `/run-triggers/:id` |
| **Teams & Team Access** | `teams_integration_test.go`, `team_access_integration_test.go`, `team_memberships_integration_test.go` | `/organizations/:org/teams`, `/teams/:id`, `/team-workspaces`, `/team-workspaces/:id`, `/teams/:id/relationships/users` |
| **Project Team Access** | `team_project_access_integration_test.go` | `/team-projects` (`filter[project][id]=...`), `/team-projects/:id` |
| **OAuth / VCS** | `oauth_clients_integration_test.go`, `oauth_tokens_integration_test.go` | `/organizations/:org/oauth-clients`, `/oauth-clients/:id`, `/oauth-clients/:id/oauth-tokens`, `/oauth-tokens/:id` |
| **Tokens (User / Team / Org)** | `users_integration_test.go`, `organization_tokens_integration_test.go`, `team_tokens_integration_test.go` | `/account/details`, `/users/:id/authentication-tokens`, `/teams/:id/authentication-tokens` (+ legacy `/authentication-token`), `/organizations/:org/authentication-token`, `/authentication-tokens/:id` |
| **Assessment Results / Drift** | `assessment_results_integration_test.go` | `/assessment-results/:id`, `/assessment-results/:id/{json-output,json-schema,log-output}`, workspace `current-assessment-result` |

#### Out-of-Scope (Post-1.0)

Skip or filter out these suites during 1.0 conformance runs:

- **Private Registry & No-Code:** `registry_modules_integration_test.go`, `no_code_modules_integration_test.go`, private provider registry tests.
- **Policy as Code (Sentinel/OPA):** `policies_integration_test.go`, `policy_checks_integration_test.go`, `policy_sets_integration_test.go`.
- **Run Tasks & Cost Estimation:** `run_tasks_integration_test.go`, `cost_estimates_integration_test.go`.
- **Self-Hosted Agent Pools:** `agent_pools_integration_test.go`, `agent_tokens_integration_test.go`.
- **Notifications, SSH Keys, Audit Trails, Billing:** `notification_configurations_integration_test.go`, `ssh_keys_integration_test.go`, `audit_trails_integration_test.go`, subscription/billing/admin endpoints.

### 1.3 Protocol, JSON:API Serialization & Header Quirks

`go-tfe` uses `github.com/hashicorp/jsonapi` (a fork of `google/jsonapi`) and has strict wire-format expectations that our server must honor:

1. **Initialization & `/api/v2/ping`:**
   - `tfe.NewClient(cfg)` sends a `GET /api/v2/ping` (`PingEndpoint = "ping"`) to verify reachability, calibrate its internal rate limiter, and cache server metadata headers.
   - Our server **must** implement `GET /api/v2/ping` returning `204 No Content` (or `200 OK`) with the headers below.
2. **Required & Inspected Headers:**
   - **Request headers sent by `go-tfe`:**
     - `Authorization: Bearer <token>`
     - `Content-Type: application/vnd.api+json`
     - `Accept: application/vnd.api+json`
   - **Response headers parsed by `go-tfe`:**
     - `Content-Type: application/vnd.api+json` (mandatory for JSON:API payloads; binary uploads/downloads use `application/octet-stream`).
     - `TFP-API-Version`: dotted-decimal version string (e.g., `2.5` / `2.6` / `2.10`), cached and exposed via `client.RemoteAPIVersion()`. Returning a current version (e.g. `2.10`) prevents legacy-server capability downgrade or minimum-version errors.
     - `TFP-AppName`: identifies HCP Terraform vs. Terraform Enterprise (powers `client.IsCloud()` / `client.IsEnterprise()`).
     - `X-TFE-Version`: optional TFE release identifier (exposed via `client.RemoteTFEVersion()`).
     - `X-RateLimit-Limit`: optional numeric requests/second ceiling (HCP Terraform defaults to `30`; `go-tfe` uses this during `/api/v2/ping` to configure its client-side token bucket, so returning a generous limit or omitting it cleanly avoids client throttling).
3. **JSON:API Struct Tag Quirks (`hashicorp/jsonapi`):**
   - Primary resources must carry exact `type` strings (e.g., `"workspaces"`, `"runs"`, `"state-versions"`, `"vars"`, `"varsets"`, `"team-projects"`, `"run-triggers"`).
   - `PATCH` payloads omit unset pointer fields (`jsonapi:"attr,...,omitempty"`): our handlers **must treat missing attributes as "no change"** rather than resetting fields to zero values, and only clear nullable fields when explicitly set to `null`.
   - Relationships use `{ "data": { "type": "...", "id": "..." } }` (to-one) or `{ "data": [ ... ] }` (to-many). Polymorphic relationships (`polyrelation`, e.g. `locked-by` on a workspace pointing to a `runs` or `users` resource) must return the exact concrete `type`.
4. **Pagination (`ListOptions` & `Pagination`):**
   - Query params: `page[number]` (1-indexed) and `page[size]`.
   - Response `meta.pagination` object **must** use kebab-case keys:
     ```json
     {
       "meta": {
         "pagination": {
           "current-page": 1,
           "prev-page": null,
           "next-page": 2,
           "total-pages": 3,
           "total-count": 55
         }
       }
     }
     ```
5. **Sideloading (`include=`):**
   - `go-tfe` sends comma-separated `include=` query params (e.g., `include=organization,current_run`, `include=outputs`, `include=plan,apply,configuration_version`).
   - When `include` is requested, the server **must** populate both `data.relationships.<rel>.data` **and** the top-level `"included": [ ... ]` array with full resource objects; otherwise `go-tfe` leaves nested struct pointers empty or partially hydrated.
6. **JSON:API Error Schema:**
   - All non-2xx responses must return `Content-Type: application/vnd.api+json` and an `errors` array:
     ```json
     {
       "errors": [
         {
           "status": "404",
           "title": "not found",
           "detail": "workspace ws-123 not found",
           "source": { "pointer": "/data/attributes/name" }
         }
       ]
     }
     ```
   - `go-tfe` maps HTTP `401` → `ErrUnauthorized`, `404` → `ErrResourceNotFound`, `409` → conflict/lock errors, `422` → validation errors with concatenated `title`/`detail`, and retries `429` / `5xx`.

---

## 2. `hashicorp/terraform-provider-tfe` Acceptance Test Suite

**Repository:** <https://github.com/hashicorp/terraform-provider-tfe>  
**Provider Docs:** <https://registry.terraform.io/providers/hashicorp/tfe/latest/docs>

Running the upstream `terraform-provider-tfe` acceptance tests against our server is the highest-leverage way to guarantee that our **Terraform-based self-hosting configuration** (managing projects, workspaces, variables, variable sets, team permissions, run triggers, and cross-workspace outputs as code) works identically to HCP Terraform.

### 2.1 How Acceptance Tests Run

Acceptance tests live in **`internal/provider/`** alongside each resource and data/ephemeral source implementation and are executed via `make testacc` or direct `go test`.

#### Driving Environment Variables

| Env Var | Purpose | Notes |
| --- | --- | --- |
| `TF_ACC` | Enables Terraform Plugin Testing acceptance framework | Must be `1` |
| `TFE_HOSTNAME` | Target hostname (defaults to `app.terraform.io`) | e.g., `tfc.local.test:8787` |
| `TFE_ADDRESS` | Full URL fallback used by underlying `go-tfe` client helpers | e.g., `https://tfc.local.test:8787` |
| `TFE_TOKEN` | Admin/user API token | Required |
| `TFE_ORGANIZATION` | Default organization name for tests that rely on a pre-existing org | Optional / test-dependent |
| `TFE_SSL_SKIP_VERIFY` | Skip TLS verification for local self-signed dev certs | `true` for local CI |

```bash
export TF_ACC=1
export TFE_HOSTNAME="tfc.local.test:8787"
export TFE_TOKEN="<admin-token>"
export TFE_SSL_SKIP_VERIFY=true

# Via Makefile
TESTARGS="-run 'TestAccTFE(Project|Workspace|WorkspaceSettings|Variable|VariableSet|WorkspaceVariableSet|ProjectVariableSet|RunTrigger|Team|TeamAccess|TeamProjectAccess|Outputs)_'" make testacc

# Or directly via go test
go test -v ./internal/provider/... -count=1 -timeout 60m \
  -run 'TestAccTFE(Project|Workspace|Variable|VariableSet|Team)_basic'
```

### 2.2 Target Resource & Data Source Acceptance Tests for Self-Hosting Validation

| Terraform Resource / Data Source | Test File (`internal/provider/`) | Test Function Prefix | Validates in Self-Hosting Module |
| --- | --- | --- | --- |
| `tfe_organization` | `resource_organization_test.go` | `TestAccTFEOrganization_` | Org bootstrap & settings |
| `tfe_project` | `resource_project_test.go` | `TestAccTFEProject_` | Project CRUD, import, naming |
| `tfe_workspace` | `resource_workspace_test.go` | `TestAccTFEWorkspace_` | Workspace CRUD, project assignment, tags, VCS repo, TF version, import |
| `tfe_workspace_settings` | `resource_workspace_settings_test.go` | `TestAccTFEWorkspaceSettings_` | `execution_mode` (`remote`/`local`), `global_remote_state`, `remote_state_consumer_ids` |
| `tfe_variable` | `resource_variable_test.go` | `TestAccTFEVariable_` | `terraform`/`env` categories, `hcl`, `sensitive` write-only semantics |
| `tfe_variable_set` | `resource_variable_set_test.go` | `TestAccTFEVariableSet_` | Org-level & global variable sets, priority |
| `tfe_workspace_variable_set` | `resource_workspace_variable_set_test.go` | `TestAccTFEWorkspaceVariableSet_` | Attaching/detaching varsets to workspaces |
| `tfe_project_variable_set` | `resource_project_variable_set_test.go` | `TestAccTFEProjectVariableSet_` | Attaching/detaching varsets to projects |
| `tfe_run_trigger` | `resource_run_trigger_test.go` | `TestAccTFERunTrigger_` | Source → target workspace run chaining |
| `tfe_team` | `resource_team_test.go` | `TestAccTFETeam_` | Team CRUD & org-level permissions |
| `tfe_team_access` | `resource_team_access_test.go` | `TestAccTFETeamAccess_` | Built-in (`read`/`plan`/`write`/`admin`) & custom workspace permissions |
| `tfe_team_project_access` | `resource_team_project_access_test.go` | `TestAccTFETeamProjectAccess_` | Project-scoped team RBAC (`read`/`write`/`maintain`/`admin`/custom) |
| `data.tfe_outputs` & `ephemeral.tfe_outputs` | `data_source_outputs_test.go` / `ephemeral_outputs_test.go` *(or `resource_outputs_test.go`)* | `TestAccTFEOutputs_` / `TestAccTFEOutputsDataSource_` | Cross-workspace remote state output sharing (including sensitive outputs & Terraform 1.10+ ephemeral consumption) |
| `tfe_oauth_client` | `resource_oauth_client_test.go` | `TestAccTFEOAuthClient_` | VCS provider connection wiring |
| `tfe_organization_token` / `tfe_team_token` | `resource_organization_token_test.go`, `resource_team_token_test.go` | `TestAccTFEOrganizationToken_`, `TestAccTFETeamToken_` | CI/CD token lifecycle |

*(Note: Individual sub-tests inside `resource_workspace_test.go` that require paid/post-1.0 features—such as `agent_pool_id` or Sentinel policy sets—should be excluded via `-skip` regexes during 1.0 runs.)*

---

## 3. `hashicorp/terraform` CLI `cloud` Backend & Service Discovery Tests

**Repository:** <https://github.com/hashicorp/terraform>  
**Docs:** [Remote Service Discovery](https://developer.hashicorp.com/terraform/internals/remote-service-discovery) · [Login Protocol](https://developer.hashicorp.com/terraform/internals/login-protocol) · [Cloud Block](https://developer.hashicorp.com/terraform/cli/cloud/settings)

### 3.1 Upstream Test Packages in `hashicorp/terraform`

| Package | Purpose | How It Runs |
| --- | --- | --- |
| `internal/cloud` | Core `cloud` backend (`backend_plan.go`, `backend_apply.go`, `state.go`, unit/mock tests) | Standard `go test ./internal/cloud/...` (uses in-process mock TFE server; excellent reference for exact expected payloads) |
| `internal/cloud/e2e` | **Live end-to-end tests** against a real TFC/TFE server, including `migrate_state_single_to_tfc_test.go` (`terraform init -migrate-state`) and `cloud_plan_test.go` (remote plan runs) | `TF_ACC=1 TFE_HOSTNAME=<host> TFE_TOKEN=<token> go test -v ./internal/cloud/e2e/... -timeout=30m` |
| `internal/command/e2etest` | End-to-end CLI binary tests exercising real `terraform` subprocesses | `TF_ACC=1 go test -v ./internal/command/e2etest/...` |
| `internal/command/login` | `terraform login` OAuth 2.0 + PKCE (`login.v1`) loopback callback handling | Standard `go test ./internal/command/... -run TestLogin` |

### 3.2 Remote Service Discovery (`/.well-known/terraform.json`)

Every CLI session against a custom hostname begins with an unauthenticated `GET https://<hostname>/.well-known/terraform.json` (`Content-Type: application/json`):

```json
{
  "tfe.v2": "/api/v2/",
  "tfe.v2.1": "/api/v2/",
  "tfe.v2.2": "/api/v2/",
  "state.v2": "/api/v2/",
  "login.v1": {
    "client": "terraform-cli",
    "grant_types": ["authz_code"],
    "authz": "/oauth/authorization",
    "token": "/oauth/token",
    "ports": [10000, 10010]
  }
}
```

#### Service Key Semantics

| Key | Target | Why It Must Be Advertised |
| --- | --- | --- |
| `tfe.v2` | `/api/v2/` | Baseline TFE API v2 discovery for organizations, workspaces, runs, and variables. |
| `tfe.v2.1` | `/api/v2/` | Gates extended remote run options (`-refresh=false`, `-refresh-only`, `-replace=ADDRESS`, run variables). |
| `tfe.v2.2` | `/api/v2/` | Gates newer `cloud {}` block capabilities (project-scoped workspace lookup, tag-based workspace selection, enhanced remote operation payloads, state version outputs). |
| `state.v2` | `/api/v2/` | State storage, locking, and two-step state-version upload protocol for `cloud` and legacy `remote` backends. |
| `login.v1` | Object | Enables `terraform login <hostname>` via OAuth 2.0 Authorization Code Grant with **PKCE** (`client`, `authz`, `token`, `grant_types: ["authz_code"]`, optional `ports` loopback range). CLI writes acquired token to `~/.terraform.d/credentials.tfrc.json` (Terraform CLI does **not** manage refresh tokens). |
| `modules.v1`, `providers.v1` | *(Post-1.0)* | Omit in 1.0 until private registry is implemented. |

### 3.3 Protocol & CLI Changes Across Terraform 1.7 – 1.17+

While HashiCorp kept the core `/api/v2/` wire protocol backward-compatible through 1.17, a self-hosted server targeting **Terraform >1.17** must account for these behavioral additions:

- **Terraform 1.7 (Jan 2024):** Config-driven `removed` blocks and `for_each` on `import` blocks execute inside remote runs and surface in structured run output.
- **Terraform 1.8 (Apr 2024):** Provider-defined functions and cross-type state moves (`moved` blocks) during remote execution.
- **Terraform 1.9 (Jun 2024):** Cross-object variable validation evaluated during remote plan stages.
- **Terraform 1.10 (Nov 2024):** **Ephemeral values** (ephemeral variables, outputs, and resources) — secrets must not be persisted into state files or plan artifacts; `tfe_outputs` gained an `ephemeral` resource counterpart. Improved CLI tolerance for HCP Terraform API error responses.
- **Terraform 1.11 (Feb 2025):** **Write-only arguments** for managed resources — remote runners must execute Terraform ≥1.11 cleanly without leaking write-only values in logs or state.
- **Terraform 1.12 – 1.13 (May–Aug 2025):** **Managed resource identity** metadata carried in state format; state serialization/storage must preserve unknown/newer top-level state JSON fields verbatim (never re-serialize/strip state JSON!).
- **Terraform 1.14 – 1.15 (Late 2025–Early 2026):** Provider-driven **Actions (`action` blocks)** and **List Resources**; improved CLI diagnostic logging and stability for CLI-driven runs.
- **Terraform 1.16 (Aug 2026):** `cloud` block workspace selection by **key/value tags containing uppercase letters** during `terraform init` — tag filter query handling on `GET /api/v2/organizations/:org/workspaces` must preserve case/key-value semantics accurately.
- **Terraform 1.17 (Oct 2026):**
  - **`-minimal-refresh` planning flag:** Skips unnecessary refresh API calls for unchanged resources during remote and local plans (ensure runner passes through CLI flags/options cleanly).
  - **Terraform Policy GA:** Policy evaluation summaries (`terraform query -policies`) integrated into CLI output (post-1.0 for server-side enforcement, but runner should not choke on policy blocks).
  - **Dynamic variables/locals in `required_providers`:** Evaluated during remote `terraform init`.

### 3.4 Exact HTTP Call Sequences per Terraform CLI Command

Every authenticated call below follows an initial `GET /.well-known/terraform.json` and `GET /api/v2/ping`, and sends `Authorization: Bearer <token>` and `Content-Type: application/vnd.api+json`.

#### 1. `terraform login <hostname>`
1. `GET https://<hostname>/.well-known/terraform.json` → reads `login.v1` (`client`, `authz`, `token`, `grant_types`, `ports`).
2. CLI starts local loopback server (`http://127.0.0.1:<port>/login`) and opens browser to `<authz>?client_id=...&redirect_uri=...&response_type=code&code_challenge=...&code_challenge_method=S256&state=...`.
3. Server authenticates user and redirects back to `http://127.0.0.1:<port>/login?code=...&state=...`.
4. CLI sends `POST <token>` (`application/x-www-form-urlencoded`) with `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`.
5. Server returns `{ "access_token": "<token>", "token_type": "bearer" }`. CLI stores token in `~/.terraform.d/credentials.tfrc.json`.

#### 2. `terraform init` (and `terraform init -migrate-state`)
1. `GET /.well-known/terraform.json`
2. `GET /api/v2/ping`
3. `GET /api/v2/organizations/:org/entitlement-set` *(verifies `operations: true` for remote runs; return `true` for 1.0 capabilities, `false` for post-1.0 features)*
4. Resolve workspace(s):
   - By name: `GET /api/v2/organizations/:org/workspaces/:name` (or `POST /api/v2/organizations/:org/workspaces` if auto-creating a named workspace, resolving project via `GET /api/v2/organizations/:org/projects` when `project` is specified in `cloud.workspaces`).
   - By tags: `GET /api/v2/organizations/:org/workspaces?search[tags]=...` (note Terraform 1.16 uppercase key/value tag handling).
5. `GET /api/v2/workspaces/:workspace_id/current-state-version` *(returns `404` if brand new workspace with no state yet)*.
6. If `-migrate-state`: locks workspace (`POST .../actions/lock`), uploads migrated state (`POST /api/v2/workspaces/:workspace_id/state-versions` + optional `PUT` to `hosted-state-upload-url`), unlocks workspace (`POST .../actions/unlock`).

#### 3. `terraform plan` (Speculative vs. Normal)
- **Remote Execution Mode (`execution-mode: "remote"`):**
  1. `GET /api/v2/organizations/:org/workspaces/:name` (and `GET /api/v2/organizations/:org/entitlement-set`)
  2. `POST /api/v2/workspaces/:workspace_id/configuration-versions` with `speculative: true` (for `terraform plan`) or `speculative: false` (for `terraform apply` / saved plan), `auto-queue-runs: false`. Response includes signed `upload-url`.
  3. `PUT <upload-url>` (`Content-Type: application/octet-stream`) streaming the `.tar.gz` configuration archive (respecting `.terraformignore`).
  4. Poll `GET /api/v2/configuration-versions/:cv_id` until `status == "uploaded"`.
  5. `POST /api/v2/runs` referencing `workspace` and `configuration-version`, plus run options (`plan-only: true` for speculative plan, `is-destroy`, `refresh`, `refresh-only`, `target-addrs`, `replace-addrs`, `variables`, `message`).
  6. Poll `GET /api/v2/runs/:run_id?include=plan,apply,configuration_version` (and `GET /api/v2/plans/:plan_id`) as status transitions `pending` → `plan_queued` → `planning` → `planned` / `planned_and_finished` / `errored`.
  7. Stream plan logs from `GET <plan.attributes.log-read-url>` (incremental byte-range or offset reads). **Framing requirement:** Terraform CLI / `go-tfe` log readers treat ASCII **STX (`0x02`)** as start-of-log and **ETX (`0x03`)** as end-of-log EOF sentinel when polling a live `log-read-url`.
- **Local Execution Mode (`execution-mode: "local"`):**
  1. `POST /api/v2/workspaces/:workspace_id/actions/lock` (body `{ "reason": "..." }`)
  2. `GET /api/v2/workspaces/:workspace_id/current-state-version` → `GET <hosted-state-download-url>`
  3. Local plan executes on CLI machine.
  4. `POST /api/v2/workspaces/:workspace_id/actions/unlock`

#### 4. `terraform apply`
- **Remote Execution Mode:**
  1. Same steps 1–7 as `terraform plan`, except `speculative: false` and `plan-only: false`.
  2. When run reaches `planned` (and `has-changes: true`, not auto-apply), CLI prompts user (`yes`/`no`):
     - On `yes`: `POST /api/v2/runs/:run_id/actions/apply` (`{ "comment": "..." }`).
     - On `no`: `POST /api/v2/runs/:run_id/actions/discard`.
     - On `Ctrl+C`: `POST /api/v2/runs/:run_id/actions/cancel` (or `force-cancel`).
  3. Poll `GET /api/v2/runs/:run_id` and `GET /api/v2/applies/:apply_id` through `apply_queued` → `applying` → `applied` / `errored`.
  4. Stream apply logs from `GET <apply.attributes.log-read-url>` until ETX (`0x03`).
- **Local Execution Mode:**
  1. `POST /api/v2/workspaces/:workspace_id/actions/lock`
  2. `GET /api/v2/workspaces/:workspace_id/current-state-version` → `GET <hosted-state-download-url>`
  3. Local apply executes.
  4. **Upload new state version** (`POST /api/v2/workspaces/:workspace_id/state-versions`):
     - **Inline mode:** includes `serial`, `md5`, `lineage`, and base64-encoded `state` directly in `data.attributes`.
     - **Two-step upload mode (preferred by modern Terraform CLI for large states):** omits `state`, passes `serial`, `md5`, `lineage`, `json-state-outputs` (or `hosted-json-state-upload-url`). Server creates a `pending` state version and returns `hosted-state-upload-url` and `hosted-json-state-upload-url`. CLI performs `PUT <hosted-state-upload-url>` (`Content-Type: application/octet-stream`, raw binary `.tfstate`) and optional `PUT <hosted-json-state-upload-url>`, after which server transitions state version to `finalized`.
  5. `POST /api/v2/workspaces/:workspace_id/actions/unlock`

#### 5. `terraform destroy`
- Identical to `terraform apply`, except remote runs pass `is-destroy: true` in `POST /api/v2/runs` (and local mode computes a destroy plan locally before locking, applying, pushing the empty state version, and unlocking).

#### 6. `terraform output`
1. `GET /api/v2/organizations/:org/workspaces/:name`
2. `GET /api/v2/workspaces/:workspace_id/current-state-version?include=outputs` *(and/or `GET /api/v2/workspaces/:workspace_id/current-state-version-outputs`, or downloads `hosted-state-download-url` when full state is needed)*.
3. Formats and prints non-sensitive/sensitive output values.

#### 7. `terraform state list` / `pull` / `push` / `mv` / `rm`
- **`state list` & `state pull` (read-only):**
  1. `GET /api/v2/organizations/:org/workspaces/:name`
  2. `GET /api/v2/workspaces/:workspace_id/current-state-version`
  3. `GET <hosted-state-download-url>` (raw state JSON, no bearer token required if presigned/secret-token URL, or authenticated if same-origin).
- **`state push`:**
  1. `POST /api/v2/workspaces/:workspace_id/actions/lock`
  2. `GET /api/v2/workspaces/:workspace_id/current-state-version` *(verifies lineage & serial unless `-force`)*
  3. `POST /api/v2/workspaces/:workspace_id/state-versions` (+ `PUT <hosted-state-upload-url>` for two-step upload)
  4. `POST /api/v2/workspaces/:workspace_id/actions/unlock`
- **`state mv` & `state rm`:**
  1. `POST /api/v2/workspaces/:workspace_id/actions/lock`
  2. `GET /api/v2/workspaces/:workspace_id/current-state-version` → `GET <hosted-state-download-url>`
  3. Mutates state JSON in-memory and increments `serial`.
  4. `POST /api/v2/workspaces/:workspace_id/state-versions` (+ `PUT <hosted-state-upload-url>`)
  5. `POST /api/v2/workspaces/:workspace_id/actions/unlock`

#### 8. `terraform force-unlock <LOCK_ID>`
1. `GET /api/v2/organizations/:org/workspaces/:name`
2. `POST /api/v2/workspaces/:workspace_id/actions/force-unlock`

#### 9. `terraform workspace list` / `select` / `new` / `delete`
- **`workspace list`:** `GET /api/v2/organizations/:org/workspaces` (paginated; filtered by tags/project when configured in `cloud.workspaces`).
- **`workspace select <name>`:** `GET /api/v2/organizations/:org/workspaces/:name` (updates local `.terraform/environment`).
- **`workspace new <name>`:** `POST /api/v2/organizations/:org/workspaces` (assigns `relationships.project` if configured in `cloud.workspaces`).
- **`workspace delete <name>`:** `DELETE /api/v2/organizations/:org/workspaces/:name` (or `actions/safe-delete` when empty-state check applies).

---

## 4. Other Reusable Community Compatibility Test Suites

| Project | Repository & Test Location | What It Tests | Reusability Notes |
| --- | --- | --- | --- |
| **OTF / TofuTF** | [`leg100/otf`](https://github.com/leg100/otf) (forked as [`tofutf/tofutf`](https://github.com/tofutf/tofutf)) · Co-located Go `*_test.go` tests inside `internal/` packages (server, run, state, workspace, daemon) | Exercises full TFE API v2 contracts, configuration tarball uploads, run status state machines (`pending` → `planning` → `planned` → `applying` → `applied`), state locking, and real Terraform/OpenTofu CLI subprocess execution against an in-process server. | MIT/MPL-style Go reference patterns; tightly coupled to OTF's Go daemon harness, so best used as a blueprint for test scenarios (especially CLI run cancellation, lock contention, and state rollback edge cases) rather than imported verbatim. |
| **WebbPulse-Terraform** | [`WebbPulse/WebbPulse-Terraform`](https://github.com/WebbPulse/WebbPulse-Terraform) · [`backend/e2e/test_cloud_block.py`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_cloud_block.py) | Black-box Python E2E script driving the stock Terraform CLI with a native `cloud {}` block (`init`, `plan`, `apply`, `output`, `destroy`) against a serverless backend. | **License caveat:** Repo's [`LICENSE`](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/LICENSE) excludes commercial use and modification. Do **not** copy code; study only the test matrix concepts when authoring our own clean-room Tier 2 suite. |
| **Terrakube** | [`terrakube-io/terrakube`](https://github.com/terrakube-io/terrakube) · Spring Boot / JUnit 5 API & controller integration tests + CLI-driven `cloud {}` verification workflows | Validates TFE API v2 workspace/run/state controller mappings, remote execution orchestration, and `terraform login` / `plan` / `apply` CLI sequences. | Java/Spring-specific test harness; useful as a cross-check for subtle TFE API v2 JSON:API edge cases (e.g. `entitlement-set`, state output formats, and run status enums). |
| **OpenAPI / Conformance Suites** | *None official from HashiCorp* | N/A — HashiCorp keeps its HCP Terraform API OpenAPI definitions internal (used to generate `go-tfe/v2`). | Treat `go-tfe` + `terraform-provider-tfe` + `hashicorp/terraform` `internal/cloud/e2e` as the authoritative conformance suites. |

---

## 5. Recommended Tiered Compatibility Test Strategy

To get sub-second feedback during development while proving strict Terraform >1.17 and `terraform-provider-tfe` compatibility in CI, organize tests into three tiers:

### Tier 1: Fast `workerd` / Vitest Contract & Protocol Tests (Every Commit, <30s)

Run inside Cloudflare's `workerd` runtime via `@cloudflare/vitest-pool-workers` (no external processes or network):

- **Service Discovery & Headers:** Verify `GET /.well-known/terraform.json` exposes `tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, `login.v1`; verify `GET /api/v2/ping` returns `TFP-API-Version`, `TFP-AppName`, and `Content-Type: application/vnd.api+json`.
- **JSON:API Wire Contract:** Snapshot/schema assertions for every 1.0 resource (`type`, `id`, `attributes`, `relationships`, `included`, `meta.pagination` kebab-case keys, and `errors: [{status, title, detail, source}]` on 400/401/403/404/409/422).
- **PATCH Partial-Update Safety:** Verify omitted attributes are preserved and explicit `null` clears nullable fields.
- **State Integrity & Locking (Durable Object):** Verify concurrent lock contention (`409 Conflict`), lineage/serial mismatch rejection, force-unlock auditing, both inline base64 and two-step (`hosted-state-upload-url` + `hosted-json-state-upload-url`) uploads, and verbatim state JSON preservation (Terraform 1.12+ resource identity fields).
- **Run State Machine & Log Framing:** Verify `pending` → `plan_queued` → `planning` → `planned` → `apply_queued` → `applying` → `applied` transitions, speculative runs cannot be applied, stale plans are rejected, `cancel`/`discard`/`force-cancel` work, and `log-read-url` streams STX (`0x02`) … ETX (`0x03`) framing cleanly.
- **RBAC & Token Matrix:** Verify User, Team, and Organization tokens across Org/Project/Workspace permissions (`read`, `plan`, `write`, `admin`, custom).

### Tier 2: Real `terraform` CLI (>1.17) Black-Box E2E Tests Against Local `workerd` (Every PR, ~2–4 min)

Boot our Worker locally (`wrangler dev` / `workerd` with ephemeral local D1/R2/DO state and a local HTTPS TLS terminator or proxy for `/.well-known/terraform.json`), point a real pinned **Terraform >1.17** binary (e.g., `1.17.x` + latest minor) at it using a null/random/local test provider fixture:

1. **`terraform login`:** Automated headless OAuth 2.0 + PKCE callback test validating `login.v1` and `~/.terraform.d/credentials.tfrc.json` generation.
2. **Workspace & Init Flows:** `terraform init` by workspace name, by project, and by **uppercase key/value tags** (1.16+); `terraform workspace list / new / select / delete`; `terraform init -migrate-state` from a local state file.
3. **Remote Execution Lifecycle:**
   - Speculative `terraform plan` (verify non-applyable, no workspace lock held, logs streamed cleanly).
   - Normal `terraform plan` with `-minimal-refresh` (1.17+), `-target`, `-replace`, and `-refresh-only`.
   - `terraform apply` (confirm prompt + `-auto-approve`), verifying approved plan artifact is applied and `terraform output` returns expected values (including sensitive & ephemeral 1.10+ handling).
   - `terraform destroy` (`is-destroy: true`).
4. **Local Execution & State Commands:**
   - Switch workspace to `execution-mode: "local"`, run `plan` / `apply`, then exercise `terraform state list`, `pull`, `mv`, `rm`, `push`, and `terraform force-unlock`.
5. **Cutover & Crash Recovery Test:**
   - Migrate a workspace with existing state, verify zero-diff plan, apply a change, **interrupt a second run mid-execution**, verify lock/run recovery, and cleanly destroy test resources.

### Tier 3: Upstream HashiCorp Compatibility Suites in CI (Nightly / Pre-Release & API-Touching PRs)

Pin upstream HashiCorp repos to explicit release tags/SHAs in a CI workflow that starts our server and executes curated subsets directly against it:

1. **`hashicorp/go-tfe` Integration Subset:**
   - Run with `ENABLE_TFE_INTEGRATION_TESTS=true`, `TFE_ADDRESS`, `TFE_TOKEN`, and `-run` allowlisting our 1.0 resource families (Organizations, Projects, Workspaces, Variables, Variable Sets, Runs, Plans, Applies, Configuration Versions, State Versions, Run Triggers, Teams, Team Access, Team Project Access, OAuth Clients, Org/Team/User Tokens, Assessment Results).
2. **`hashicorp/terraform-provider-tfe` Acceptance Subset:**
   - Run with `TF_ACC=1`, `TFE_HOSTNAME`, `TFE_TOKEN`, `TFE_SSL_SKIP_VERIFY=true`, targeting `TestAccTFE(Organization|Project|Workspace|WorkspaceSettings|Variable|VariableSet|WorkspaceVariableSet|ProjectVariableSet|RunTrigger|Team|TeamAccess|TeamProjectAccess|Outputs)_` (excluding post-1.0 agent-pool/policy subtests via `-skip`).
   - Also run `terraform plan` / `apply` / `destroy` on **our own self-hosting Terraform module** using the stock `hashicorp/tfe` provider against a fresh local instance as a permanent regression gate.
3. **`hashicorp/terraform` `internal/cloud/e2e` Subset:**
   - Run `TF_ACC=1 TFE_HOSTNAME=... TFE_TOKEN=... go test -v ./internal/cloud/e2e/...` (starting with `migrate_state_single_to_tfc_test.go` and `cloud_plan_test.go`) against a build of Terraform >1.17 to catch subtle CLI-side regressions as HashiCorp ships new Terraform minor releases.

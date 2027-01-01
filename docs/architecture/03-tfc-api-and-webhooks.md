# 03 — Terraform Cloud API and stock clients

Terroir serves a single organization over HTTPS. A stock Terraform CLI selects its workspace through `cloud {}`. The official TFE provider manages resources through the same API. Inside a remote run, Terraform uses a separate HTTP backend scoped to that run.

Workspaces default to Terraform 1.17.3. See [compatibility](../../apps/docs/src/content/docs/reference/compatibility.md#client-versions) for supported versions and provider checks.

[Execution and ownership](#1-execution-and-ownership) · [Login](#2-discovery-and-login) · [Operations](#3-operation-guide) · [Limits](#4-wire-format-and-limits) · [Transfers](#5-signed-transfers) · [GitHub Actions](#6-github-actions) · [Testing a change](#7-testing-a-change)

## 1. Execution and ownership

Choose the boundary that matches the operation.

| Caller | Where Terraform runs | What controls the target |
| --- | --- | --- |
| CLI with local execution | User's machine | The selected cloud workspace holds state. The local process supplies the configuration, providers and credentials. Expect no remote run. |
| CLI, API or Action with remote execution | A fresh runner for each phase | Terroir resolves the workspace, configuration, state and variables. Assert a remote run ID when verifying execution. A successful exit alone can hide a fallback to local mode. |
| Terraform inside a remote phase | Stock binary with a generated HTTP backend override | The backend URL contains the Terroir workspace ID. The current receipt and phase authorize that URL. |
| `hashicorp/tfe` provider | Wherever the calling configuration executes | Hostname, organization, resource IDs and the permissions of the provider credential. Management authority is separate from backend access. |

**Inside a remote phase, `terraform.workspace` is `default`.** The [stock HTTP backend](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/backend/remote-state/http/backend.go#L311-L329) supports only that workspace. A CLI selection such as `prod` still determines which Terroir state is used. Supply an explicit Terraform input such as `var.environment` and a separately scoped cloud identity for target selection. Never use `terraform.workspace` to choose accounts, regions or destructive targets in remote code. Review existing conditional expressions before moving a local workspace to remote execution.

The [directory](../../apps/control-plane/src/directory/store.ts) reserves names and publishes settings by revision. [Workspace state](../../apps/control-plane/src/state/actor.ts) owns locks, writer admission and the committed head. The [run actor](../../apps/control-plane/src/runs/actor.ts) owns the run decision and phase results. A configuration can exist before any run. Raw state, archives, plans and log segments live in encrypted object storage. Follow the [state machines](10-state-machines.md) for durable transitions and the [implementation contracts](09-implementation-contracts.md) for policy.

## 2. Discovery and login

1. `GET /.well-known/terraform.json` exposes `tfe.v2`, `tfe.v2.1`, `tfe.v2.2` and `state.v2` at `/api/v2/`. `login.v1` advertises client `terraform-cli` and the authorization code flow. There is no private module or provider registry.
2. `GET /api/v2/ping` returns 204 with `TFP-API-Version: 2.7` and `TFP-AppName: Terraform Enterprise`. A caller may send a token. The CLI uses numeric version checks for basic operations, saved plans and minimal refresh. Discovery aliases do not enable features. Do not infer an Enterprise build number from these headers.
3. `terraform login <hostname>` opens `/oauth/authorize`. Access authenticates the user. Consent binds the request to the signed-in user, S256 challenge, client and exact `http://localhost:<port>/login` callback on ports 10000–10010. The callback echoes the CLI's opaque state. `POST /oauth/token` accepts the client identity in Basic or the form body and exchanges a single-use, 60-second code for a revocable 90-day user token. A failed verifier consumes the code.
4. `terraform init` reads the entitlement set and workspace permissions, execution mode, version and project. Check `operations` and the effective mode. For migration, use interactive `terraform init`. For legacy installations, follow [cutover and verification](../../infra/bootstrap/README.md#migrate-once) before releasing the local backup.

[Discovery and routing](../../apps/control-plane/src/index.ts) keep the browser and machine paths distinct. Browser aliases under `/api/internal/v2/` require verified Access. Browser writes and socket handshakes check the origin. Stock clients use a bearer token under `/api/v2/` except for public ping. A signed transfer validates its own path. See [OAuth](../../apps/control-plane/src/identity/oauth.ts), [credential scopes](../../apps/control-plane/src/identity/credentials.ts) and the [edge route policy](09-implementation-contracts.md#access-streams-and-protocol).

## 3. Operation guide

Paths in this section are relative to `/api/v2` unless they start with `/internal/` or `/api/v1/`. Treat IDs, upload URLs and download URLs as opaque. Use the [provider inventory](07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory) for the supported Terraform resources and data sources.

### 3.1 Organizations and projects

- Read the current identity at [`/account/details`](../../apps/control-plane/src/identity/tokens.ts). `can-manage-user-tokens` is true only in browser sessions, where users can create personal tokens. Both `two-factor` flags are false because Terroir has no local second factor. Check Cloudflare Access or the identity provider for MFA policy.
- Read `/organizations`, `/organizations/:org`, `/organizations/:org/entitlement-set` and `/admin/terraform-versions`. Organization creation and deletion return 403. Organization PATCH accepts only `default-execution-mode`.
- List or create projects at `/organizations/:org/projects`. Read, update and delete by ID at `/projects/:id`. Preserve the default project. Move workspaces with `POST /projects/:id/relationships/workspaces`. A move requires `admin` on both projects, changes inherited grants, clears project-bound cloud grants and direct GitHub trust, and cancels pending runs. It returns 409 while an apply is running or not confirmed as stopped.
- `data.tfe_project` resolves `filter[names]` case-insensitively and returns the stored spelling. Use that exact spelling in CLI configuration. `data.tfe_projects` lists visible projects. See [project and workspace handlers](../../apps/control-plane/src/directory.ts) and the [case-insensitive index](../../apps/control-plane/migrations/0001_initial.sql).

### 3.2 Workspaces and tags

List or create at `/organizations/:org/workspaces`. Read, PATCH, DELETE or POST to `/actions/safe-delete` using either `/workspaces/:id` or `/organizations/:org/workspaces/:name` as the base. Safe deletion checks emptiness while fenced. The reserved `platform-bootstrap` workspace cannot be moved, renamed or deleted.

`terraform workspace list`, `select` and `new` depend on the CLI's workspace mapping. A single named mapping selects one workspace. For discovery across workspaces use tags. The [listing query](../../apps/control-plane/src/directory/list.ts) applies visibility, project, name and tag filters before counting or paging.

- Both project and workspace resources expose `/tag-bindings` and `/effective-tag-bindings`. PATCH direct bindings. A workspace value shadows the same project key.
- Legacy flat tags use `/relationships/tags` on a workspace and `search[tags]` on the list. Indexed bindings use pairs such as `filter[tagged][0][key]=Env` and `filter[tagged][0][value]=Prod`. Preserve case. A request can name at most 50 different tag filters.
- The [settings parser](../../apps/control-plane/src/directory/input.ts) accepts remote and local modes. An unsupported version, an agent pool or a non-null `vcs-repo` returns 422. Omitting `terraform-version` on update preserves the workspace pin. List exact pins with `GET /api/v2/admin/terraform-versions`. The provider can round-trip settings such as `queue-all-runs` and `structured-run-output-enabled`. An upload's own `auto-queue-runs` controls dispatch. The workspace embedded in a run advertises text logs.

### 3.3 Configuration versions and runs

1. `POST /workspaces/:id/configuration-versions` reserves a version for 15 minutes. Upload a gzip tar archive to the URL returned by that POST. As in [HashiCorp's API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/configuration-versions), reads, lists and included resources omit the upload URL. Repeating the same bytes is safe. Different bytes conflict. Read status at `/configuration-versions/:id`. An expired reservation needs a new version.
2. `auto-queue-runs` defaults to true. Automatic dispatch uses a deterministic run ID and disables automatic apply. With explicit false the upload queues nothing. The CLI and Action create their own runs.
3. `POST /runs` relates a workspace to its configuration version. Use a distinct `Idempotency-Key` for each logical request. Retry the same request verbatim. The key scopes the run ID to the caller and workspace. A different configuration conflicts. Other changed options do not identify a new run. If the public request omits the version or sends a null relationship, use the newest eligible configuration by creation order. Ordinary uploads become eligible on publication, provisional versions only after successful apply. Speculative versions never qualify. Browser reruns and drift use the last successful apply.
4. `POST /runs` returns 429 with `Retry-After` when the workspace has 200 unfinished runs of the same kind (speculative and saved plans, or ordinary runs). A repeated request for an existing run still returns it. A caller who sends more than about 300 of these requests a minute also gets 429. `X-RateLimit-Reset` paces the retries of stock clients. An upload with automatic dispatch returns 409 instead and keeps the configuration, so queue its run explicitly. Schedules, drift checks and triggers are exempt.
5. An admitted [run](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/run) has a `plan-queueable-at` timestamp even while waiting for its turn. Poll `/runs/:id`, `/plans/:id` and `/applies/:id`. List by workspace or organization under `/runs` on that resource. Read `permissions` and `actions` together. `run-events`, `task-stages` and `policy-checks` return empty collections for client compatibility.

| CLI operation | Configuration flags with auto-queue off | Result |
| --- | --- | --- |
| `plan` | Speculative | Read-only plan. May run concurrently. Cannot be promoted. |
| `plan -out=FILE` | Provisional | `save-plan=true`. The local file references the remote run. A saved plan releases its queue position. |
| `apply` or `destroy` | Neither flag | Join the writer queue. Respect explicit `auto-apply=false`. Destroy also sets `is-destroy` and checks workspace policy. |
| `apply FILE` | Reuse saved run | Reauthorize, rejoin the queue and recheck the pinned state and inputs before dispatch. A stale plan needs a new plan. |

The [admission rules](../../apps/control-plane/src/runs/admission.ts) cover refresh, refresh-only, minimal refresh, targets, replacements, run variables and empty applies. Minimal refresh requires Terraform 1.17.3. Refresh-only cannot combine with destroy or minimal refresh. Configuration generation and action invocation are unsupported. See [configuration publication](../../apps/control-plane/src/runs/configuration-store.ts), [run routes](../../apps/control-plane/src/runs.ts) and [client flags](12-terraform-client-contract.md#upload-execute-and-follow-logs).

**The `tfe_workspace_run` destroy sentinel is a success signal.** The [pinned provider](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/workspace_run_helpers.go#L161-L174) treats the 422 detail `Configuration version is missing` as a successful no-op during destruction. Reserve it for an authorized public destroy with no selected version on a pristine, unlocked remote workspace where destroy is enabled. Exclude CI, bootstrap and browser requests. The [workspace guard](../../apps/control-plane/src/state/actor.ts) checks for prior state, pending writes, recovery and publication evidence. Missing artifacts, explicit bad IDs and uncertain outcomes must stay errors. Reusing that text could make Terraform forget resources that still exist.

While `pending` or `confirmed`, Terraform may also read [the organization queue and capacity](12-terraform-client-contract.md#following-a-queued-run). Both must stay readable for the authorized caller. Abandoning the CLI does not revoke an accepted approval. Inspect the original run before resubmitting.

### 3.4 Approval, cancellation and recovery

POST decisions to `/runs/:id/actions/:action`. Accepted actions return 202 except a recovery retry, which returns 201 with the new run. Poll the run for its result.

| Action | Guard and effect |
| --- | --- |
| `apply` or `discard` | A caller with apply permission decides while the plan is waiting. Bootstrap requires a human organization owner. Self-approval is allowed. Approval may require a comment. A concurrent decision or stale plan can return 409. |
| `cancel` | An authorized caller requests a graceful stop. Execution authority closes immediately. |
| `force-cancel` | An administrator can escalate a still-running phase after the 30-second grace period. Confirm termination before releasing the writer. |
| `retry` | Terroir recovery extension. A workspace admin or owner acknowledges possible untracked changes, supplies a reason and confirms the current head. Bootstrap requires an owner. Verify the stop, then start one fresh plan with automatic apply disabled. |

A regular approval holds its writer position. A saved plan waits without that position. [Dispatch](../../apps/control-plane/src/runs/dispatch.ts) rechecks the decision, current state identity, recovery generation, effective variable revision and cloud grants.

An interrupted apply can change real infrastructure before its first checkpoint. Preserve the last committed head and any staged evidence. An unlock cannot resolve this uncertainty. See [admission and recovery](10-state-machines.md#admission-and-recovery) for retry, adoption and reconciliation.

### 3.5 State versions and outputs

The [cloud state API](../../apps/control-plane/src/state.ts) serves CLI state operations, including import, pull, push, list, show, move and removal. Treat state and plan JSON as sensitive.

- POST `lock`, `unlock` or `force-unlock` under `/workspaces/:id/actions/`. Stock `terraform force-unlock` expects `org/workspace`. The service pins the generation at request start for stock clients. The browser must submit the lock it displayed. Force unlock cannot displace a live run.
- POST `/workspaces/:id/state-versions` while holding the lock. Send a nonnegative serial, hex MD5 and the applicable lineage. In a workspace with remote execution only an organization admin, the owner or the organization token may write state here, because runs save theirs through the HTTP backend. With local execution the caller needs state write and apply. The commit checks this again. A forced push additionally requires workspace admin authority and audit. Inline state is base64. Omitting it returns a pending version with separate raw and optional show-JSON upload URLs. Only validated raw bytes can advance the head.
- Read `/workspaces/:id/current-state-version` or `/state-versions/:id`. List under the workspace or query `/state-versions` with `filter[organization][name]` and `filter[workspace][name]`. A workspace without a current version returns 404 for that read.
- Read `/workspaces/:id/current-state-version-outputs` or `/state-versions/:id/outputs`. Lists preserve `detailed-type` and return null for sensitive values. An authorized detail request to `/state-version-outputs/:id` can release a sensitive value after audit. CI cannot read sensitive details.
- A producer manages explicit consumers at `/workspaces/:id/relationships/remote-state-consumers`. A shared executor gets a minimal workspace with `include=outputs` and **all current outputs, including sensitive values**. Historical values require state read access. A consumer grant gives no raw state access. A regular data source may persist secrets in downstream state. Bootstrap cannot share its outputs.
- Use POST and [DELETE](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#delete-remote-state-consumers) for individual grants. Deleting a workspace removes its grant. A later DELETE ignores absent IDs and still removes the requested live grants. Live targets must be readable. [PATCH](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#replace-remote-state-consumers) on the stock API requires organization-wide workspace management. The browser uses a separate, revision-checked edit that requires visibility of the complete prior list.

An upload acknowledgement identifies the version created by that declaration. It may already be historical. Terroir exposes `is-current` in the version attributes and `X-Terroir-State-Current` on a successful raw PUT. See [replay and forced writes](12-terraform-client-contract.md#state-has-two-different-protocols).

#### Internal runner HTTP backend

The [runner override](../../containers/tf-runner/src/phase.ts) configures `/internal/tf-http-backend/v1/workspaces/:wsId`. It supplies Basic credentials via `TF_HTTP_USERNAME=run` and `TF_HTTP_PASSWORD` over TLS. [Backend handlers](../../apps/control-plane/src/state/backend.ts) check the live workspace, phase and receipt.

| Method and suffix | Behavior |
| --- | --- |
| `GET /state` | Plan reads its pinned snapshot with locking disabled. Apply reads the current head. Empty state returns 204. |
| `POST /lock` | Apply submits Terraform's lock object. Conflict returns 423 and the holder's lock JSON. |
| `POST /state?ID=<lock-id>` | Apply can checkpoint repeatedly under the same receipt. Replayed identical bytes cannot move the head backward. |
| `DELETE /unlock` | Apply supplies the matching lock ID in the body. |

### 3.6 Variables, access and automation

| Family | Integration points |
| --- | --- |
| [Variables](../../apps/control-plane/src/variables.ts) | Workspace `/vars` and variable set `/relationships/vars` support collection and item operations. A false 404 on item refresh can remove a resource from Terraform state. Preserve a sensitive value when PATCH omits it, but require a new one to change its key, category or HCL setting. Creating, changing or deleting an environment variable also needs `plan` on the workspace, or on every workspace the set reaches. Read effective workspace values through `/all-vars` with secrets redacted. |
| [Variable sets](../../apps/control-plane/src/variables/resolve.ts) | List or create under `/organizations/:org/varsets`. Manage `/varsets/:id` and its project or workspace relationships. Any change to a project-owned set needs variable write on [every workspace it reaches](../../apps/control-plane/src/variables/reach.ts), before and after the change. A new attachment also needs `plan` on what it adds, and a set with an environment variable needs it wherever a rename, new priority, detachment or deletion can change the winning value. A project attachment also reaches workspaces created later. Attaching a project-owned set with a sensitive variable to another workspace needs project admin. Priority sets can override even CLI values. Changes to effective inputs invalidate saved plans. |
| [Teams and members](../../apps/control-plane/src/identity/teams.ts) | Manage teams and organization memberships under the organization. Public team relationships cover direct assignments. The browser also shows inherited Access groups. Manage grants through `/team-projects` and `/team-workspaces`. |
| [Tokens](../../apps/control-plane/src/identity/tokens.ts) | User creation of a personal token requires that user's browser session. Team and organization issuance needs token-management permission. Protect provider state containing newly issued tokens. |
| [Run triggers](../../apps/control-plane/src/automation.ts) | Create under the destination workspace's `/run-triggers` with a source workspace. List with `filter[run-trigger][type]` set to `inbound` or `outbound`. Read or delete `/run-triggers/:id`. Reject cycles. A successful state change can trigger downstream work. Drift schedules use `/api/v1/admin/schedules/:workspaceId`. |

## 4. Wire format and limits

Use JSON:API resource types, IDs, hyphenated attributes and relationship linkage. Errors carry `errors[]` with string status and detail. Distinguish an omitted PATCH field from false, null or an empty value. Treat an unsupported include as unavailable. The [workspace presenter](../../apps/control-plane/src/directory/resources.ts) and [run presenter](../../apps/control-plane/src/runs/presentation.ts) implement specific relationships such as `current-run.plan` and `workspace.organization`. Each related object still needs authorization.

Page with `page[number]` and `page[size]`. Directory and run lists default to 20 and cap at 100. Follow `meta.pagination.next-page` until null. Output lists have different defaults below. Reads use a primary-backed directory session because stock clients do not propagate custom bookmarks.

**The smallest applicable limit wins.** Raising the deployment ceiling does not raise the endpoint limits.

| Payload | Current limit |
| --- | --- |
| [Incoming HTTP](../../apps/control-plane/src/index.ts) | 95 MiB per request by default. Setup can raise it only to a verified limit. Ordinary API request bodies are capped at 1 MiB. Signed transfers, runner endpoints and workspace state creation have separate bounds. |
| [Configuration upload](../../apps/control-plane/src/runs/configuration.ts) | 32 MiB compressed, 48 MiB expanded and at most 10,000 tar headers. The [extractor](../../packages/runner-port/src/archive.ts) rejects links, duplicate paths and traversal. It skips uploaded `.terraform` caches. |
| [State creation](../../apps/control-plane/src/state/uploads.ts) | 12 MiB for the entire JSON body including base64 overhead. Use the pending protocol for large raw state. The [output projection](../../apps/control-plane/src/state/scan.ts) is limited to 2 MiB and 150,000 tokens. |
| [Runner artifacts](../../apps/control-plane/src/runner.ts) | 32 MiB each for the binary plan, plan JSON and provider lock file. Log writes use chunks up to 64 KiB. |
| [Run inputs](../../apps/control-plane/src/runs/admission.ts) | Up to 256 variables and 32,768 UTF-16 code units for the serialized variables array. Up to 256 targets and 256 replacements. |
| [Team changes](../../apps/control-plane/src/identity/teams.ts) | Up to 1,000 relationship IDs within a 64 KiB request body. |

## 5. Signed transfers

### 5.1 Transfer scope

Use the returned URL unchanged except for log pagination. The [transfer code](../../apps/control-plane/src/signed.ts) encrypts the principal and authenticates the configured origin, verb, path and expiry. The handler rechecks the live identity and permissions on use. Never log the URL or forward incidental authorization to storage.

State downloads, `GET /plans/:id/json-output` and `GET /plans/:id/json-output-redacted` require state read access and redirect with 307 to short-lived same-origin URLs. `GET /configuration-versions/:id/download` returns authorized bytes directly. Plain `terraform show` uses a [limited renderer](../../apps/control-plane/src/runs/display.ts) that preserves resource addresses, change kinds and counts. Treat both addresses and the raw values in `terraform show -json` as confidential. A phase’s `log-read-url` normally lasts three hours. An unfinished apply with a longer timeout gets its phase timeout plus an hour, up to 25 hours. Fetch the phase again when the link expires. Closed-run plans and logs expire after 30 days by default. Active and recovery references are preserved.

### 5.2 Client behavior that changes outcomes

| # | Client expectation | Consequence |
| --- | --- | --- |
| 1 | [go-tfe log reader](https://github.com/hashicorp/go-tfe/blob/v1.112.0/logreader.go#L49-L136) replaces the query | Count bytes across one STX, the payload and one terminal ETX. `offset` starts at zero. `limit` defaults to 64 KiB and caps at 1 MiB including markers. An empty live poll is not EOF. |
| 2 | [Terraform apply](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_apply.go#L254-L260) skips three lines | The runner emits a three-line preamble before useful apply output. |
| 3 | The CLI can confirm as soon as planning finishes | Publish the durable decision state before reporting a finished plan. A stale confirmation needs a fresh plan. |
| 4 | A redirected download may carry authorization | Verify the signed path independently. Never use the incidental header as transfer authority. |
| 5 | CLI output decoding needs complete values and types | Return all outputs by default. Honor explicit page sizes through 100. Preserve sensitive redaction on current and historical lists. |
| 6 | Configuration uploads can omit authorization | Accept a bare octet-stream PUT to the issued URL. The path carries authority. |
| 7 | Raw state and show JSON may arrive concurrently | Accept either order. Track auxiliary failure separately. Avoid blocking the head on optional JSON. |
| 8 | go-tfe recognizes pending state by error text | Return 422 with `latest state version is still pending` on delayed unlock. A generic 409 means lock conflict. |
| 9 | The CLI treats `canceled` as failure | With both `X-Terraform-Integration: cloud` and `Terraform-Version`, project `force_canceled` to `canceled`. Keep `cancellation-kind=force_canceled` and the original audit outcome. These headers grant no access. |

## 6. GitHub Actions

Terroir has no GitHub App and receives no webhooks. [The Actions](../../actions/README.md) exchange GitHub proof at `POST /api/v1/ci/token-exchange`. [Trust rules](../../apps/control-plane/src/identity/trust.ts) bind the workspace, workflow, repository, event and permitted scope. A 60–900 second credential can be renewed only with fresh proof.

A speculative plan requires a plan grant. A protected main push can request queue or apply according to the workspace rule. The Action uploads an archive, creates a run and polls metadata. It reports a link and counts. CI has no raw logs, plan JSON or state download. A manual handoff ends the job after the plan and link are published. A job that reaches its deadline first must report an incomplete result. Neither outcome confirms the run. Bootstrap allows a protected main push to queue a normal plan and requires owner approval in Terroir.

## 7. Testing a change

Start from the [stock client contract](12-terraform-client-contract.md) and its [known upstream mismatches](12-terraform-client-contract.md#known-mismatches-with-upstream-tests). [Testing](../../.agents/skills/run-upstream-suites/SKILL.md) explains how to run the upstream suites. Test the clients that users run.

- Compare local and remote execution with the same trusted configuration. Check state identity, the presence or absence of a remote run, explicit target inputs and the output of `terraform.workspace`.
- Exercise saved-plan confirmation after a competing state write. Require stale rejection. Confirm a forced stop produces a failing CLI exit.
- Verify parallel raw and auxiliary uploads, locked retry, current and historical output redaction, revocation between list and detail, and a provider refresh with a clean second plan.
- Test both a pristine destroy and a missing configuration on a workspace with state. Only the first can be a provider no-op. Keep fixture adaptations, exclusions and failing upstream assertions visible in results.

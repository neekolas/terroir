# 12 — What the stock Terraform clients send

Terroir serves the unmodified Terraform CLI and the `hashicorp/tfe` provider, so their observable behavior is part of its API contract. This chapter records what those clients send and how Terroir answers. [Chapter 03](03-tfc-api-and-webhooks.md) covers the API itself.

Source links describe the reference clients [Terraform 1.17.3](https://github.com/hashicorp/terraform/blob/v1.17.3/go.mod) and [tfe 0.84.0](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/go.mod). Both use go-tfe **v1.112.0** and also depend on go-tfe v2, so testing the latest SDK alone misses them. When you qualify a new client version, recheck its transitive go-tfe version and each linked behavior, then run the [upstream suites](../../.agents/skills/run-upstream-suites/SKILL.md).

## Login, startup and selection

1. **Discovery and login.** Public discovery includes `tfe.v2` and `login.v1`. [Login](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/command/login.go#L783-L806) binds IPv4 loopback but sends `http://localhost:<port>/login`. Terroir checks the exact URL against the advertised port range and binds the single-use authorization code to redirect, user, client and S256 challenge. It returns the opaque state unchanged. OAuth client authentication can arrive in Basic or in the form body. Conflicting identities are rejected.
2. **Entitlements.** [Cloud initialization](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend.go#L386-L455) reads organization entitlements. An absent `operations` entitlement can silently switch the client to local execution. A test of remote execution must therefore assert a *remote run ID* as well as the exit status.
3. **API version.** [Ping](https://github.com/hashicorp/go-tfe/blob/v1.112.0/tfe.go#L745-L777) can carry a bearer token. Its version headers must be present even on a bodyless 204. The CLI checks `TFP-API-Version` for the baseline (2.5), [saved plan support (2.6) and minimal refresh (2.7)](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_plan.go). Terroir reports **2.7** and an application name of `Terraform Enterprise`, which selects the Enterprise branch of the provider. Extra discovery keys enable nothing.
4. **Workspace selection.** Clients send flat `search[tags]` or [indexed bindings](https://github.com/hashicorp/go-tfe/blob/v1.112.0/tag.go#L34-L45) such as `filter[tagged][0][key]=Env&filter[tagged][0][value]=Prod`. Terroir intersects exact, case-sensitive keys and values with project, access and name filters **before** pagination, so counts cannot reveal hidden workspaces. Stock clients do not forward custom bookmarks. A newly created or renamed object must be readable from the primary.
5. **Backend activation.** [Moving to `cloud {}`](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/command/meta_backend.go#L2922-L2966) uses interactive `terraform init`. The CLI does not support `-reconfigure`, `-migrate-state` or `-force-copy` with cloud. Follow the [migration guide](../../apps/docs/src/content/docs/start/migrate.md) for the backup and checks around it.

## Upload, execute and follow logs

[Configuration versions](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/configuration-versions) exist before runs. Each has its own ID and an immutable archive hash. A run references a version and pins its inputs. A speculative or abandoned upload never replaces the drift baseline. The API default for `auto-queue-runs` is true. Explicit false means **zero** runs until the caller creates one.

| [CLI operation](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_plan.go#L135-L175) | Configuration flags with auto-queue off | [Run behavior](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/run) |
| --- | --- | --- |
| `plan` | speculative true, provisional false | Plan-only is inferred from the speculative version even when the attribute is absent. Cannot be promoted. |
| `plan -out` | speculative false, provisional true | `save-plan` true. The local file refers to a remote run. It parks without owning the mutation queue. |
| `apply` or `destroy` | both false | Explicit auto-apply false wins even on an auto-apply workspace. Destroy also sets `is-destroy`. |
| `apply` of a saved reference | reuse the same run | Reauthorize, enqueue and check freshness under the new grant. Never run a second plan implicitly. |

Runs honor refresh, refresh-only, targets, replacements and run variables. Despite the 2.7 API header, `minimal-refresh` returns 422 for [workspace versions](../../packages/domain/src/terraform.ts) that lack the flag. Responses carry the relationships, permissions and actions the CLI reads, such as `is-confirmable` and `is-cancelable`. Approval readiness is persisted before a plan shows as finished. CLI and browser confirmations race for one decision. [CLI task-stage reads](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_taskStages.go#L43-L61) can occur even though run tasks are unsupported, so empty task stages and policy relationships must be valid.

[The go-tfe LogReader](https://github.com/hashicorp/go-tfe/blob/v1.112.0/logreader.go#L49-L136) replaces the entire query, so the signature lives in the path. Bytes are indexed across **one** STX, the payload and **one** terminal ETX. The requested limit includes the markers. An empty live poll is not the end of the file. Split UTF-8 and marker-only reads must survive the move from live segments to the archive. The log link outlives the phase it follows, with revocation checks on each read. A 60-second artifact link could not serve it.

[Plan JSON](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/plans) redirects with 307 to a short-lived signed object. Full JSON is gated as strictly as state.

### Following a queued run

[Terraform 1.17.3](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_common.go#L60-L213) can poll `GET /api/v2/organizations/:org/runs/queue` while a run is `pending` or `confirmed`. A failed poll can end the CLI session even though the approved apply will still execute. Terroir returns paged run summaries with ID, status and workspace linkage, grouped by workspace ID in admission order. Each workspace schedules its own runs, so `position-in-queue` is zero and the CLI waits without reporting a global position.

The [capacity response](https://github.com/hashicorp/go-tfe/blob/v1.112.0/organization.go#L157-L162) at `GET /api/v2/organizations/:org/capacity` counts `pending` and `confirmed` as pending, and `planning` and `applying` as running. Both endpoints exclude runs awaiting approval, stopping runs and terminal runs. Both apply `runs:read` before counting or paging. CI sees only runs from its own job in its admitted workspace.

### Showing a saved remote plan

[Terraform 1.17.3](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/backend_show.go#L60-L66) requests `plans/:id/json-output` for `show -json` and `plans/:id/json-output-redacted` for plain `show`. The first requires `state:read` and the second `plans:read`, at the redirect and at download. Every team grant that includes one includes the other. Only [agents](13-agents.md) can have `plans:read` alone. The signed path binds the representation. Treat raw JSON as secret and use `show -json` only in a protected environment.

Terroir streams the encrypted plan into [Terraform’s display format](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/command/jsonformat/plan.go#L30-L53). It keeps actions, counts, public addresses and top-level attribute names. It masks even nonsensitive values and hides nested keys and import IDs. Keep secrets out of names and instance keys.

The renderer accepts plan format 1.2. Unsupported shapes, deferred changes and action invocations return 422. Oversized displays return 413. The size limits are constants in [display.ts](../../apps/control-plane/src/runs/display.ts) and [scan.ts](../../apps/control-plane/src/state/scan.ts).

## State has two different protocols

### External clients: the cloud API

* **Locks.** [Workspace lock and unlock](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L334-L364) use a reason and the authenticated holder. They send no lock ID. [Force unlock](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L501-L534) expects `org/workspace` as CLI input. A held workspace returns 409. When a pending upload delays unlock, the 422 error text must contain `latest state version is still pending`, which triggers the SDK's [unlock retry](https://github.com/hashicorp/go-tfe/blob/v1.112.0/workspace.go#L1227-L1248). A generic 409 maps to a different [SDK error](https://github.com/hashicorp/go-tfe/blob/v1.112.0/tfe.go#L1058-L1085).
* **[State creation](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-versions).** The caller must hold the lock and be [allowed to write state directly](05-auth-rbac-and-oidc.md#62-presets-and-capabilities). [Terraform](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L295-L333) sends lineage, serial, hex MD5, force, base64 JSON outputs and an optional run. State arrives as inline base64 or as a pending upload. [The SDK](https://github.com/hashicorp/go-tfe/blob/v1.112.0/state_version.go#L295-L326) PUTs raw state and optional show JSON **concurrently**, then reads the version. Either order, duplicate delivery and a missing auxiliary write must all work. Only verified raw bytes establish the head.
* **Sensitive output lists.** Output lists return `null` for sensitive values, on current and historical versions, following the [API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-version-outputs). The client fetches each sensitive value by ID, and every detail request is authorized against current permissions.
* **[Download](https://github.com/hashicorp/go-tfe/blob/v1.112.0/state_version.go#L395-L407).** The SDK can send Authorization. Terroir returns a same-origin authenticated URL, then a 307 to a same-origin signed path, because [Go can forward credentials to subdomains](https://pkg.go.dev/net/http#Client). Signed routes ignore incidental authorization. Redact signed links in paths as well as queries.
* **Replay within a lock.** If a forced upload of A is followed by B, retrying A under the same lock returns its original receipt. B stays current. Terroir reports `is-current` on the version and `X-Terroir-State-Current` on the raw PUT. To replace B deliberately, reread the current version and acquire a fresh lock. Prefer a rollback, which creates a new serial.
* **Large uploads.** Terraform uploads with a [background context](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L295-L327). The [90-second timeout](https://github.com/hashicorp/go-cleanhttp/blob/v0.5.2/cleanhttp.go#L22-L43) in its HTTP client applies to idle connections only. Active transfers still depend on intermediary deadlines, link validity at admission, lock authority and the 15-minute publication ticket. A transfer error can follow a committed write. Inspect the version before retrying.

### Runner containers: the HTTP backend

The [stock HTTP backend](https://developer.hashicorp.com/terraform/language/backend/http) sends Basic credentials from `TF_HTTP_USERNAME` and `TF_HTTP_PASSWORD`. The password is the phase credential, bound to workspace, phase, receipt, expiry and the active grant. It is passed only through the environment.

| Request | Terroir's answer |
| --- | --- |
| GET with no state | 204 |
| LOCK while held | 423 with the current lock JSON |
| Update with the wrong `ID` query, or against a changed head | 409 |
| UNLOCK with the wrong body ID | 409 |

An apply can checkpoint repeatedly. Plans run with `-lock=false` against a pinned snapshot and have no permission to write state.

## Provider refresh is part of the write contract

* **Destroying a workspace run.** The provider matches the 422 detail `Configuration version is missing` [by case-insensitive substring](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/workspace_run_helpers.go#L56-L65) and records a successful no-op. Terroir reserves that phrase for an authorized public destroy request with no named configuration and a pristine, unlocked remote workspace. Returning it for missing storage, uncommitted uploads, imported state or an uncertain mutation would make the provider forget resources that still need destruction.
* **Variables.** [Variable read](https://github.com/hashicorp/go-tfe/blob/v1.112.0/variable.go#L189-L204) needs `GET /workspaces/:id/vars/:var_id`. A false 404 [removes the resource from state](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/resource_tfe_variable.go#L594-L606). A redacted value survives a PATCH that omits it. Absent, null, false and empty are distinct.
* **Outputs.** The [data source](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/data_source_outputs.go#L151-L175) and [ephemeral resource](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/ephemeral_resource_outputs.go#L99-L122) request the workspace by name with `include=outputs`, then GET sensitive values by ID. An approved consumer sees a minimal workspace projection and **all** shared outputs. It gets no state download. Producer, consumer and share are checked on every lookup. `detailed-type` drives [CLI output decoding](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L551-L605), and a missing type can force a fallback to full state. The data source can persist secrets in the consumer's state.
* **Included resources.** Responses intern included resources by type and ID, merge nested linkage onto that one object and drop unauthorized edges.
* **Workspace deletion.** Name and ID routes both work, including [safe delete](https://github.com/hashicorp/go-tfe/blob/v1.112.0/workspace.go#L1082-L1138), which rechecks that the workspace is empty under its lock.

## CLI projection for a forced stop

[Terraform's cloud run handling](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/cloud_run.go) checks for `canceled`. Given `force_canceled` alone, the CLI exits successfully. When a run detail request carries both `X-Terraform-Integration: cloud` and `Terraform-Version`, Terroir reports a forced stop as `status=canceled` and keeps `cancellation-kind=force_canceled`. The stored status, audit event and other API clients keep the precise outcome. These headers select a representation and confer no authority. Confirm that the stock process exits nonzero when qualifying a new release.

## Known mismatches with upstream tests

These upstream assertions contradict Terroir's behavior or the documented API. Leave them failing and never relax the product to satisfy them.

| Upstream test | Expectation | Terroir |
| --- | --- | --- |
| [go-tfe state version outputs](https://github.com/hashicorp/go-tfe/blob/v1.112.0/state_version_integration_test.go#L750) | Plaintext sensitive values in a historical output list | Returns `null`, as the API documents |
| [Provider workspace defaults](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/resource_tfe_workspace_test.go#L2081) | New workspaces share state with the whole organization | Private by default, as the [API documents](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#create-a-workspace) |
| [Terraform cloud E2E](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/cloud/e2e) tag migration | Waits for an older prompt | The current CLI shows a different prompt |
| [go-tfe variable updates](https://github.com/hashicorp/go-tfe/blob/v1.112.0/variable_integration_test.go) "with category set" | A sensitive variable changes category without a new value | Returns 422 until the request supplies the value |
| Terraform cloud E2E run variables | Plaintext command-line overrides | Protects command-line values as sensitive |

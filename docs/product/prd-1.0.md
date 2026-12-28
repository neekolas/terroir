# Terroir v1.0 product requirements

**One organization can manage Terraform using its own Cloudflare account.** An engineer can use stock Terraform, inspect a plan in the browser, leave it for approval, apply it once and recover if execution stops halfway through. The platform team controls where state, credentials and audit evidence live.

The [implementation contracts](../architecture/09-implementation-contracts.md) define the safety properties. The [state machines](../architecture/10-state-machines.md) describe how to enforce them. This document states what 1.0 must do. The product is a release candidate. The [compatibility page](../../apps/docs/src/content/docs/reference/compatibility.md) separates verified behavior from checks that are still outstanding. Items under **Later** are not implemented.

## 1. People and responsibilities

- **Organization owner.** Install Terroir, protect the bootstrap repository, verify recovery, approve bootstrap changes, configure identity and delegate administration.
- **Organization admin.** Manage projects, users, teams and operating policy within delegated privileges. Review the audit history.
- **Project lead.** Manage workspace settings, variables, schedules, output grants and dependencies with the appropriate project and workspace grants.
- **Engineer.** Use the CLI or an approved repository workflow, review the plan, follow progress and inspect authorized state history. An approver may confirm their own run by default.
- **Automation.** Use a short-lived, rule-bound GitHub credential or an explicitly issued service token. Activity must remain attributable after the originating job ends.

## 2. Scope

| 1.0 | Later, not implemented |
| --- | --- |
| Stock Terraform 1.17.3 and `hashicorp/tfe` 0.84.0 for the [named resources and data sources](../architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory) | Additional versions after qualification, OpenTofu, private module and provider registries |
| One organization, projects, workspaces, direct and inherited team grants, remote and local execution | Multi-tenant hosting, billing, external agent pools |
| GitHub Actions with inbound OIDC and separate plan and apply conditions | GitHub App, inbound webhooks, native VCS connections, policy sets, run tasks, cost estimation |
| Managed Cloudflare workload identity with AWS and Google Cloud | Anthropic, OpenAI and custom credential exchanges |
| [AI agents over MCP](../architecture/13-agents.md) with the rights that each person gives their own agents, run events and webhooks to listed public hosts | Filtering events by project |
| Per-object encryption, single active root key, independent seed escrow and offline recovery | Automatic key rotation |

## 3. A usable installation

Use a pinned published CLI or a reviewed checkout. [Initialize](../../apps/docs/src/content/docs/start/install.md) a commit-ready Terraform project, edit the organization's resources and install. The CLI owns Cloudflare. Terroir owns the reserved workspace. Terraform manages the organization remotely from the first state write.

- Support human and [agent operation](../../apps/docs/src/content/docs/start/agents.md). A preview identifies the target, release, uploaded files and changes. Deployment authorization and owner approval of a specific Terraform plan are distinct decisions. Resume from observed state and receipts. Never automatically retry an uncertain mutation.
- Keep global secret values, owner sessions, deployment credentials, plans and Terraform state out of installer files and logs. Only an explicit file recovery choice can write a plaintext recovery key outside the project. Bind runtime keys through Cloudflare Secrets Store. Verify independent seed escrow before relying on the installation. Default to Cloudflare-only recovery with an explicit warning about unrecoverable key loss.
- Protect browser and OAuth consent paths with Cloudflare Access. Keep discovery and the exact machine routes in [chapter 09](../architecture/09-implementation-contracts.md#access-streams-and-protocol) reachable without an interactive login. Verify credentials at the service on every protected path.
- Bind management authority to each live bootstrap phase, including the first run. Permit team and organization token changes only for authorized owners and explicitly delegated later applies. A deployment token must never enter bootstrap Terraform or its state.
- Keep releases pinned by version and SHA-256. Preserve legacy installations' original backend, release identity and recovery procedure. Never implicitly convert a legacy installation or switch release source.
- Support maintenance drain, interruption, lockout, authenticated offline export, repair, verification and teardown. Keep the root seed separate from storage access. Preserve independent evidence of the committed head. Never infer success from an upload or an object listing.

## 4. Product behavior

### 4.1 CLI and provider

Support [Terraform discovery and the client contract](../architecture/12-terraform-client-contract.md), including `login.v1` with PKCE, `tfe.v2`, `tfe.v2.1`, `tfe.v2.2` and `state.v2`. Keep JSON:API IDs, relationships, pagination, errors, signatures and framing compatible with the pinned clients. Qualify a new version before it becomes selectable.

| Workflow | Required behavior |
| --- | --- |
| `login` and `init` | Browser consent and loopback callback, named or tag-based selection, interactive migration and safe retry |
| `workspace list/select/new` | Respect the selected mapping, project and case-sensitive tag bindings |
| `plan` | Speculative and saved plans, targets, replacements, destroy, refresh options, CLI variables and version checks |
| `apply` and `destroy` | Interactive or authorized automatic apply. Review the same run in the CLI or browser. Reject a stale saved plan. Respect the destroy setting |
| `show`, `output` and `import` | Preserve client results and error codes. Distinguish protected summaries from sensitive machine-readable data |
| `state list/show/pull/push/mv/rm` and `force-unlock` | Respect read vs write permissions, version identity, conflicting holders, lock generations and explicit force authority |
| `hashicorp/tfe` | CRUD, refresh, import where supported and a clean second plan for the [provider targets](../architecture/07-bootstrap-and-terraform-module.md). Reject `vcs-repo` with actionable guidance |

**Execution boundary.** In remote execution the runner injects Terraform's HTTP backend. Inside that phase `terraform.workspace` is `default`. Pass the deployment target explicitly to configurations that select infrastructure by workspace. In local execution the user's CLI and environment run Terraform. A remote provider session or a server-side variable must never be assumed available locally.

### 4.2 Projects, workspaces and permissions

A workspace belongs to one project. Users can manage settings declaratively or in the browser. Label Terraform and API writes **Managed by Terraform**. Disable dashboard edits and deletion for that resource. Enforce the same rule on the server. Keep authorized run operations available. Preserve IDs across renames and moves. Support descriptions, working directory, tags, execution mode and inheritance, pinned version, speculative plans, automatic apply, destroy policy and assessment settings. Keep `platform-bootstrap` fixed in its project.

The server evaluates permissions at each change and sensitive release. Show controls the caller can use. Reject stale edits even after a background refresh. A move changes inherited grants, variable sources, GitHub rules and cloud bindings. Require project admin at both ends, cancel pending runs and refuse a move during an apply. Safe deletion must refuse busy or nonempty workspaces.

Access is the sole browser identity provider. Support subject binding, team membership from direct assignment or verified groups, admin delegation, personal and service credentials, and project and workspace presets or custom capabilities. **The read preset includes state.** Offer custom run-only review. Scope queries before pagination. Deny revoked access on refreshed reads and future protected stream deliveries. Discard stale browser data when identity or permissions change.

### 4.3 Runs, logs and approval

- Serialize mutating work per workspace. Speculative plans may run concurrently against a committed state and cannot be promoted. A saved plan releases its turn. On confirmation it queues again and must pass every pin check.
- Persist the [run state and independent admission decisions](../architecture/10-state-machines.md#run-and-workspace). Reauthorize each phase. Never execute the same apply receipt twice. Distinguish completion, no changes, discarded plan, error, cancellation and forced cancellation.
- Keep manual decisions durable for seven days by default, configurable from one to 30. Support approval comments and an optional required-comment policy. Recheck the deadline, authorizations, configuration, state, variables, provider lock, platform, runner and cloud grants before execution.
- Show plan and apply progress, change counts, drift details, log search, error navigation, interruption and incomplete-log indicators. Stream resumable UTF-8 logs to the browser and framed bytes to the CLI. In protected runs, stream resource addresses and elapsed time. Report final counts after Terraform exits. Hide quoted instance keys and mask known secrets in plan and apply details, including warnings and errors. A state reader can open a separate redacted plan view showing resource changes, output actions and top-level attribute names. Hide values and quoted instance keys in that view. Avoid copying provider output or sensitive plan JSON into routine summaries.
- Request a graceful stop first. After 30 seconds an authorized administrator may force cancellation of a still-executing phase. A stop request must close dispatch authority immediately. Verify termination separately and preserve uncertainty about real-world effects.

### 4.4 State, confidentiality and recovery

Use a fresh encryption key and a bound, wrapped envelope for every state object. Validate actual bytes, digest, lineage, serial, expected head and live authorization. Support initial serial zero and explicit audited force writes. Fence every unlock, including a new lock by the same identity. Commit an upload once. Rejected bytes must never become current through a retry.

Show state history, serial, lineage, digest, related run, outputs and a redacted comparison. Require separate authority to download raw state. Approved output consumers may read **all** outputs, including sensitive values. A grant confers no raw-state download. Warn that downstream state can retain values after revocation.

A rollback or adoption creates an advancing version and preserves history. Keep refused checkpoints for inspection. An apply can change infrastructure before any checkpoint. Block automatic progression until the executor is fenced and an authorized administrator resolves the incident. Support adoption, explicit reconciliation, or **one warned retry with a fresh plan** even without prior reconciliation. Require a reason and record the actor, previous receipt and head. Only the owner may resolve bootstrap incidents.

Preserve state and audit history indefinitely. Expire closed-run logs and plans after 30 days by default, configurable. Protect active, drift and recovery references. Default to 95 MiB per request and permit increases only to a verified zone and transport limit. Explain [smaller limits for specific operations](../architecture/03-tfc-api-and-webhooks.md#4-wire-format-and-limits).

### 4.5 Variables

Support Terraform and environment variables, HCL expressions, write-only sensitive values, metadata-only edits and reusable sets. Show which source wins without revealing secrets. Distinguish the same key in different categories. Bind an accepted plan to the effective revision.

Ordinary assignments favor workspace values and more specific sets. CLI overrides outrank ordinary Terraform variables. Priority sets outrank CLI inputs and reverse the normal set ordering. Resolve equal ranks deterministically by name and ID. See [the resolver](../../apps/control-plane/src/variables/resolve.ts) for owner and bootstrap rules. Treat CLI overrides as sensitive. Once a sensitive apply could have written state, later runs must continue to protect its values even after variable deletion.

### 4.6 Drift, schedules and run triggers

Use separate five-field UTC schedules for drift checks and ordinary runs. Claim each due slot once and recover a lost acknowledgement. A drift check uses a refresh-only plan against the last applied configuration. Never remediate automatically from a drift result. Show the affected resources and link the plan. A failed check preserves known drift. Pause after five consecutive automatic failures and show why. Manual checks, cancellations, discarded and expired approvals, and results from a superseded policy never consume the budget. A manual check also cannot reset it. Pausing leaves any plan waiting for approval in place. Discard it separately to release the workspace. Require explicit opt-in to automatic apply for a scheduled run.

Reject cycles in the trigger graph, including disabled edges. One successful upstream apply that commits changed state can deliver once per edge and upstream version. A failed, speculative or unchanged result cannot cause a cascade. Give failed deliveries a visible retry. A manual retry or changed destination requires approval.

### 4.7 GitHub workflows

Require explicit conditions for each workspace's plan and apply authority. Show direct and inherited trust rules, workflow, repository and owner identity, event, ref, environment, permitted capabilities and recent decisions. Simulate decoded claims with the same evaluator used for exchange. No matching rule means denial. Never mint a token during simulation.

Use the [first-party actions](../../actions/README.md) with a trusted workflow, short-lived proof, run link and optional sanitized checks and comments. Restrict ordinary speculative plans to trusted contributors by default. Administrators own branch, checkout and environment controls. A plan executes arbitrary code with its available inputs. Never permit PR apply.

A protected merge can queue a plan for review or explicitly authorize automatic apply for an ordinary workspace. **Bootstrap skips PR plans and automatic apply.** On merge queue a plan, finish the GitHub job once the outcome and link are published, and require an organization owner to approve that run in Terroir. Expiry of the originating job cannot approve, discard or cancel the waiting run.

### 4.8 Workload identity and audit

Only the private gateway in this installation may hold the managed Cloudflare issuer binding. Bind destinations, audiences, project, workspace and phase to a verified deployment manifest. Exchange at the gateway. Supply short-lived provider credentials to the admitted runner and refresh locally. Revoke future refresh promptly and retain the latest outstanding expiry. Verify AWS and GCP with real identity and refresh checks before release.

Keep a durable audit trail for sensitive reads, authorization, credentials, configuration, locks, state changes, approval and recovery. Preserve uncertain outcomes. Never include raw state, secrets, bearer tokens or signed links in an audit event.

## 5. User experience

Use a dense, readable layout, clear type, hairline dividers and tabular numbers. Provide dark and light modes, keyboard navigation and accessible forms on narrow screens. Use domain language in user-facing copy. Keep storage, synchronization and framework names out of the application.

Make `⌘K` or `Ctrl+K` useful for navigation, workspaces, projects, run lookup, variable sets and permitted actions. Keep filter and live views responsive. A gap or reconnect must refresh the authorized snapshot. Keep the run console responsive through 50,000 lines, resumable byte delivery and archival. Distinguish a live directory from an interrupted log stream.

## 6. Criteria for leaving release candidate

These conditions must hold before 1.0 is declared complete. The [compatibility page](../../apps/docs/src/content/docs/reference/compatibility.md#what-still-needs-a-live-check) tracks what is outstanding. Follow [Testing](../testing.md) to produce the evidence. Require the supported CLI and provider workflows, AWS and GCP live refresh, a clean isolated installation, first remote approval, fresh-clone resumption, interruption, offline repair, a verified no-change plan and teardown. A disposable, isolated Cloudflare installation is sufficient. Measure the [performance scenario](../testing.md#performance-scenario). Wrong results and hangs block release. Timing alone sets no pass threshold.

# Terroir architecture

One Cloudflare installation serves one organization. The CLI, provider, GitHub Actions and browser share the same workspace, run and state decisions. A job can end while its plan awaits approval. A run can finish while its workspace still requires recovery.

Start with the [product requirements](../product/prd-1.0.md) and [user flows](../product/user-flows.md). The [implementation contracts](09-implementation-contracts.md) are the rules every change must preserve. [State machines](10-state-machines.md) identifies who can authorize each transition and how to recover a lost reply. The [compatibility page](../../apps/docs/src/content/docs/reference/compatibility.md) lists what has been verified and what still needs a live check.

## 1. High-level system architecture

```mermaid
flowchart TB
    browser["Browser and CLI consent"] --> access["Cloudflare Access"]
    access -->|"Signed assertion"| api["Control plane"]
    cli["Terraform and tfe"] -->|"Discovery, PKCE, bearer or signed transfer"| api
    action["GitHub Actions"] -->|"OIDC exchange, then scoped bearer"| api
    api -->|"Primary policy read"| d1["D1 directory and grants"]
    api --> project["ProjectDO and VariableSetDO"]
    api --> run["RunDO"]
    api --> workspace["WorkspaceDO"]
    api --> audit["AuditSinkDO"]
    api --> hub["OrgHubDO"]
    hub -->|"Invalidations"| browser
    run -->|"Authorized log frames"| browser
    run <-->|"Queue, dispatch, settle"| workspace
    run --> workflow["Workflow"]
    workflow -->|"Start or inspect the same phase"| run
    run --> runner["RunnerDO"]
    runner --> container["Temporary Terraform container"]
    container -->|"HTTP state, artifacts, logs and credential refresh"| api
    api <-->|"Private RPC"| gateway["OIDC gateway"]
    gateway -->|"Managed identity"| cloud["AWS STS or Google WIF"]
    workspace --> state["R2 state and recovery chain"]
    run --> artifacts["R2 artifacts and logs"]
    workspace --> artifacts
    audit --> history["R2 audit archive"]
```

**Read the arrows as calls or deliveries.** A reply can be lost after the receiver commits. The caller persists the intent, reads back the result by ID and retries only an idempotent step. A missing response from an apply never proves the provider did nothing.

### Three paths through the system

1. **Local execution.** Terraform runs on the client. The client locks the workspace and publishes raw state. A new version must match the live lock generation, expected head, lineage and serial rules. The service stores no remote run for that operation.
2. **Remote execution.** Upload a configuration, admit a run and acquire the workspace grant. RunDO records a different receipt for each phase. The workflow wakes execution, RunnerDO dispatches once and the container runs the pinned CLI. A reviewable plan parks in durable storage. Apply checks the original inputs again. The [HTTP backend](03-tfc-api-and-webhooks.md#1-execution-and-ownership) makes `terraform.workspace` evaluate to `default` inside the container. Use an explicit target variable.
3. **Recovery.** An interrupted apply can leave a changed resource, a committed checkpoint, a staged upload or no bytes at all. Fence the old executor, establish its outcome and require an authorized, recorded decision. Offline readers must prove the committed head independently. A state rollback creates a new version and leaves infrastructure unchanged.

## 2. Architectural decisions

| Decision | Owner and consequence |
| --- | --- |
| ADR-1 · Eight actors | [Actor map](02-actor-state-and-crypto.md#1-actor-topology). ProjectDO, WorkspaceDO, RunDO, VariableSetDO, RunnerDO, OrgHubDO, AuditSinkDO and AgentWebhooksDO each own a distinct decision or projection. IDs survive renames. |
| ADR-2 · Shared directory | [D1](02-actor-state-and-crypto.md) holds identities, grants, settings, unique names, schedules and graph edges. Use primary reads for authorization. A bookmark alone cannot detect a later revocation. |
| ADR-3 · Immutable history | [State, artifacts and audit](02-actor-state-and-crypto.md) live in separate buckets. Actors retain active references and index pages. Delete expired artifacts only after checking live and recovery references. |
| ADR-4 · State ownership | [Workspace admission](10-state-machines.md#admission-and-recovery) serializes writers. Both client uploads and the runner's HTTP backend converge on the same committed head. A runner receives no bucket key. |
| ADR-5 · Key custody | [Crypto](02-actor-state-and-crypto.md) wraps fresh data keys with X-Wing and AES-GCM. Production state uses native SSE-C. Keep the escrow seed separate from object access and independent evidence of the latest head. |
| ADR-6 · Execution | [Phases and dispatch](04-workflows-runners-and-streaming.md) use Workflows, durable receipts and disposable containers. Waiting for approval consumes no active runner. Drain before upgrades. |
| ADR-7 · Identity | [Access, OAuth, RBAC and cloud credentials](05-auth-rbac-and-oidc.md) distinguish browser assertions, human and service bearers, GitHub proofs, run authority and provider sessions. Only the private gateway mints managed identity tokens. |
| ADR-8 · Browser | [The React application](06-frontend-sync-bootstrap-and-testing.md) reads authorized HTTP snapshots. The organization socket invalidates them. Each log stream has a separate byte cursor and permission check. |
| ADR-9 · Boundaries | [Workspace layout](01-monorepo-and-boundaries.md) separates six portable TypeScript packages from Cloudflare and Node adapters. Use the frozen lock and isolated local lanes. |
| ADR-10 · Repository automation | [GitHub Actions](08-github-actions-and-inbound-oidc.md) exchange a signed proof for scoped authority. Repository administrators decide which authors and code can run. Protect merged bootstrap code as a reader of its state. |
| ADR-11 · Installation | [The CLI](07-bootstrap-and-terraform-module.md) owns the hosting stack. Terraform manages the organization from its first remote run. Deployment credentials stay outside Terraform. |
| ADR-12 · Agents | [Each person limits their own agents](13-agents.md) by project and workspace. An agent never gets more than its person has. Webhooks go only to public hosts that an admin has listed. |

## 3. Operator and engineering guides

- [Versioned releases](11-versioned-releases.md) describes one version for the CLI, modules and service, with independent Action upgrades.
- [Try the local setup](../../README.md#try-it-locally). Use only synthetic inputs on a trusted workstation.
- [Install and configure](07-bootstrap-and-terraform-module.md). Use the [quickstart](../../apps/docs/src/content/docs/start/install.md) and [operator manual](../../apps/docs/README.md).
- [Check what stock clients send](12-terraform-client-contract.md) before changing a wire response, and test against the pinned client.
- [Drain an installation](../../apps/control-plane/MAINTENANCE.md) or [recover offline](../../apps/cli/README.md). Never infer the current writer or committed head from a filename.
- [Choose and run tests](../testing.md), including parallel local stacks and the upstream suites.

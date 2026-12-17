# Implementation sprint

One orchestrator owns the integration checkout, acceptance, shared resources, verification budget and pushes. Agents implement bounded slices on branches. No PRs, merge queue, automatic deployments or routine hosted checks during the sprint. This governs **building Terroir**. Customer bootstrap repositories can still use PRs.

Read [product scope](../product/prd-1.0.md), [binding decisions](../architecture/09-implementation-contracts.md), [client behavior](../research/terraform-client-contract.md) and the [test plan](testing.md). Use the [snapshot review](review.md) to identify risks in each slice. Examples in older chapters are sketches. Escalate any new conflict with a concrete failing case.

## Sequencing

```mermaid
flowchart TD
    S["S · sandbox and local isolation"] --> F["F · contracts, tooling, fixtures"]
    F --> A["A · identity, Access, RBAC and directories"]
    F --> B["B · storage, recovery, locks and audit"]
    F --> C["C · protocol and CLI harness"]
    F --> D["D · container and private gateway probes"]
    F --> U["U · UI shell and accessible components"]
    A & B & C --> L["L · login, init, local execution, provider CRUD"]
    L & D --> R["R · remote plan, confirmation, apply, logs and recovery"]
    A & L & U --> W["W · workspace UI, sync, permissions and settings"]
    R --> G["G · Actions, drift, triggers and workload identity"]
    W & R --> V["V · live console, state and recovery UI"]
    V & G --> H["H · clean bootstrap, cutover, recovery and cleanup"]
```

An arrow gates integration of working behavior. Build against agreed interfaces earlier when useful. Ship vertical slices at L, R and H. Do not hold a working slice behind unrelated UI polish. Keep AWS/GCP live checks pending until dedicated targets arrive. Local adapters and negative tests can advance independently.

## Before assigning work

1. Record local and remote main, branch status, pre-existing edits, active services and worktrees. Fetch without resetting. Keep unrelated work intact. Check GitHub workflow triggers and Cloudflare build hooks before any push. No push may start an unapproved job.
2. Follow the [sandbox runbook](sandbox.md). Repeat its collision checks, provision the disposable namespace and verify the bindings before implementation starts. The orchestrator alone holds the deployment lease. Never distribute account credentials to the swarm.
3. At F, one owner pins Node, pnpm, cf, Vite plugin, TypeScript, formatting, dependency boundaries and root lockfile. Start with the versions verified in the runbook. Freeze actor naming, status enum, route/error shapes, migration numbers, key envelope, runner and sync ports. Build a small shared fixture driver. Run two independent local environments together before widening concurrency.
4. Keep a private ledger outside Git under `~/.agents/runs/terroir/<run-id>/`. Record each node, owner, prerequisites, allowed paths, branch, base, head, task budget, acceptance scenario, status and lease. For a sandbox include account, exact resource IDs, creator, expiry, rollback and teardown evidence. Do not store secrets, raw state or signed links there.

## Parallel worktrees

From main use `git worktree add -b codex/<slice> "$HOME/.codex/worktrees/<slice>/tfclone" main`. Attach the checkout to the chat when supported. One writer per worktree. Each installs from the same frozen lock independently. Share only the package store and immutable verified downloads. Serialize root dependency changes, migrations and shared contract edits through their owner. Coordinate a producer and its consumers before changing an interface.

Run local process trees from their checkout with [tools/lane.ts](../../tools/lane.ts). Node 24 can run it directly. Example once the application package exists:

```sh
pnpm dev
```

* One wrapper per stack. It reserves a loopback guard and checks six consecutive ports. Configure Vite with `inspectorPort: Number(process.env.TERROIR_INSPECTOR_PORT)` or false. Consume `TERROIR_{API,WEB,TLS,INSPECTOR,GATEWAY,MOCK}_PORT` explicitly. Derive origins, HMR, proxy, test URLs and host mappings at runtime. Use strict binds. If another process takes an application port after the check, fail and acquire a fresh lane. Never kill the holder. Prefer binding port zero for in-process listeners. The CLI chooses an OAuth callback from the discovery range. Serialize live login.
* Keep child processes in the launcher's process group. On exit or interruption the launcher holds the port lease, gives that group two seconds to stop and then forces remaining members to exit. It waits up to one second to confirm cleanup. A command that starts a separate session must clean it up itself.
* `TERROIR_TMP` is a private scratch directory removed at exit. Use a distinct subdirectory per fixture for working files, HOME, TF_DATA_DIR, browser profiles and plugin caches. Keep the outer pnpm HOME stable. Use worktree-local node_modules, .cloudflare, build and type outputs. One dev stack per checkout. Scope Docker resources by `TERROIR_LANE` or `COMPOSE_PROJECT_NAME`, publish ephemeral loopback ports and never use global prune. Save redacted evidence outside scratch before exit.
* The launcher removes common cloud and Terraform variables. It is **not a security sandbox**. File credentials, login profiles, local env files and network access may remain. Run upstream clients with an allowlisted environment, a disposable home and restricted egress. Only the orchestrator runs remote commands, outside the local wrapper.

## Acceptance loop

Give each agent an outcome, contract version, writable paths, explicit exclusions, failing scenario and stop condition. Require the exact SHA, diff summary, test commands and observed results, retained-test rationale, disposable checks removed, remaining uncertainty and cleanup. No agent merges, pushes, provisions shared infra, starts heavy suites or changes the requirements.

The orchestrator checks the actual base-to-head diff including generated files, affected consumers, negative paths and tests. Choose one outcome and record it.

* **Accept** when the slice demonstrates the behavior and meets the [test admission rule](testing.md). Track deferred integration evidence against its milestone. Acceptance is not a release claim.
* **Request changes** with a reproducer and expected result. Recheck the new SHA. A narrow nonarchitectural fix can close with focused evidence.
* **Dispatch adversarial review** for disputed behavior or significant risk. Freeze a clean branch at the target. Invoke `$code-factory:adversarial-review` with worktree, merge base, target, goals and outside review directory. Neutral briefs only. Follow its finder count, verification and fix-review rules. Resolve serious findings before accepting. A blocked pass has no verdict on correctness.

Use the Claude CLI sparingly. Reserve one independent Opus 5.5 read for the combined state fencing, bootstrap authority or credential boundary when a second model could change a decision. Provide a sanitized exact-SHA diff and invariants, no credentials. Use `claude -p --model claude-opus-5-5 --effort high --tools "" --no-session-persistence --output-format json` with the brief on stdin. Inspect returned model and result. Record unavailability or a mismatch instead of silently substituting a model. Verify each finding locally. Claude cannot accept a slice.

Integrate serially. Update the branch against current main, rerun impacted checks on the resulting tree, freeze the reviewed SHA and use `git merge --ff-only <accepted-sha>` on main. Resolve conflicts in the branch. A material change after review needs another acceptance decision. If a regression lands, revert the isolated change and reopen the node. No force pushes. Push `git push origin main` at validated milestones after checking remote ancestry and triggers. Verify the remote SHA. Keep costly suites off push hooks.

## Long runs and handoff

At each acceptance, failure, lease change and at least hourly while active, checkpoint the ledger. Record base and accepted SHAs, next runnable nodes, blockers, evidence paths, suite cost and resource owner. On restart inspect Git, processes, deployment versions and outstanding receipts before reassigning work. Expired leases require inspection. Never redispatch an uncertain apply. Stop widening concurrency under memory pressure or when integration backs up. Run one heavy suite at a time.

At each milestone report what passed locally, what passed live, skipped checks and outstanding risks. At the end verify teardown, port release, remote state of Git, and staged, unstaged and untracked files separately. Remove a worktree only after confirming all useful work is merged or preserved elsewhere. Leave the primary checkout and uncertain work intact.

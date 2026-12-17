# Validation record

**Release candidate · 17 December 2026.** Use the [local walkthrough](../../README.md#try-it-locally) with synthetic data. Keep production state on its current backend until the remaining gates below pass. Terroir targets a single organization, Terraform 1.17.3 and `hashicorp/tfe` 0.84.0. Qualify later versions separately.

## Release gates

| Gate | Evidence | Outstanding |
| --- | --- | --- |
| Local CLI and browser | `1770ab3` passed type checking, lint, 40 retained tests, builds and all eight local integration exercises | A machine-local harness uses synthetic Access identities and runs Terraform directly on the host. Only load trusted configuration. |
| Installation and recovery | Stock Terraform on local HTTPS, including migration and owner confirmation. On Cloudflare at `1423f2a`, remote plans, applies, drift, destroy and offline recovery of two encrypted snapshots | Verify new installation, vault recovery, owner sign-in, fresh-clone changes and upgrades on the published release in an isolated account. |
| Managed identity | The private deployment signed a real proof. Stock AWS and Google clients renewed sessions offline | Exchange and refresh on approved, dedicated AWS and GCP targets with live trust policies. No existing cloud accounts were used for this. |
| User experience under load | [Performance baseline](benchmarks.md) | The full workload ran locally. The hosted measurements cover two smaller samples. |
| Compatibility | Preserve the [original upstream assertions](testing.md#external-evidence-first). See the counts and conflicting cases below | Four expectations differ from the observed results. The two timeouts remain failures in the upstream tally. |

## What ran

### Remote bootstrap on a local service

- **CLI and documentation at `b00b140`.** Type checks, lint, 53 tests, release pins and manual build passed. A local npm archive with prebuilt Workers and a synthetic runner digest passed the isolated CLI smoke test. A simulated Cloudflare inventory showed that changing the Infisical host or Terraform files invalidated approval. Missing vault authorization stopped deployment before writes.
- **First run.** An isolated HTTPS service with local Workers, a synthetic owner and Terraform 1.17.3 exercised organization import into empty remote state. The owner approved the saved plan. Publication, a second no-change plan, repeat install and another approved workspace addition passed. The provider reported a refresh difference for `trigger_patterns` and `trigger_prefixes` on newly created workspaces with no proposed changes.
- **Upgrade.** Local Terraform and the maintenance API exercised a simulated `0.0.1` to `0.0.2` release change. The default local stack lacks a private gateway and stopped at verification. With simulated core and gateway deployments, both immediate confirmation and interrupted review followed by separate approval finished online. A different run ID was rejected.
- **Outstanding.** No published package, real registry transfer, live vault write, Access sign-in or hosted installation was exercised in this check. Earlier results below cover the prior installer.

### Local

Use one fresh [lane](../../tools/lane.ts) per stack. `pnpm dev` and `pnpm integration` already create one. The checks use mkcert HTTPS, a real Worker runtime, ephemeral SQLite and object storage, the local runner, and stock clients. No persistent test account is required.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm lint
pnpm test
pnpm build
pnpm integration node tests/cli/check.ts login
pnpm integration node tests/cli/check.ts local
pnpm integration node tests/cli/check.ts remote
pnpm integration node tests/state/check.ts
```

These commands cover the retained contracts. The orchestrator also ran disposable scenarios. They do not install fixtures, run workflows or contact cloud accounts as part of `pnpm test`.

- **State and runs.** Exercised conflicting writers, retries after loss of a response, rollback, canceled dispatches, stale saved plans, published and pending checkpoints, malformed state and offline recovery. A state with a 9,000-character map key survived export, rollback and subsequent writes. A configuration reservation blocked a false successful destroy. See the [state machines](../architecture/10-state-machines.md).
- **Actual interruption.** At `8bb4ebc` the TLS relay refused a stock Terraform backend write before commit, then in separate scenarios suppressed the acknowledgement of a committed write. Each run stopped with one staged checkpoint and blocked automatic writes. Verified adoption both with and without a committed head, explicit reconciliation after a lost reply, and a warned retry starting one fresh plan. The retry required approval, and a repeat request failed. The old checkpoint stayed available.
- **Bootstrap handoff.** Used `tfe` and `restapi` with real Terroir resources and synthetic Cloudflare infrastructure values. Revoked the setup credential, rejected its reuse, migrated the root to a fresh lineage at serial 1 and verified the receipt. At `e723b2e` the owner reviewed a masked project update and service token creation in Chromium. A browser-approved bootstrap apply changed the project, created a service token only with explicit delegation, advanced to serial 2 and returned a clean second plan. Checked a separate run without delegation, a restricted owner credential, the audit record and refresh. Cloudflare deployment metadata and Access redirects in these checks were simulated.
- **Terraform composition at `4fe8354`.** Validated the four generated roots with the frozen provider lock. Against a fresh local service, Terraform imported the one organization and created four platform resources. The [small organization](../../infra/examples/small-org.tf.example) created 19 resources with that same single import. Clean plans followed both applies and day-zero revocation. Tested grants, named project references, variable inheritance, removing drift checks without losing scheduled runs, a direct provider workspace and the [workspace module](../../infra/bootstrap/modules/terroir-workspace/main.tf) side by side. Repeated owner recovery, cutover, browser approval, state commit and a remote no-op. Missing or inconsistent apply evidence stopped the release. Release metadata and redirects were simulated.
- **Workspace trust at `4fe8354`.** A signed local GitHub fixture and the real Actions bundle exercised the [queue rule](../../infra/examples/github-rule.tf.example). It could submit a plan and could not approve it. The owner approved after the job ended. Tested two workspaces with the same rule key, rename, independent revocation, a second rule bound to a reusable workflow revision, and 13 rejected configurations. Terraform mock providers verified AWS and Google grant phases and audience construction offline. These checks used no live GitHub or cloud account.
- **Client behavior.** Exercised discovery, login, migration by name and tags, local and remote state commands, direct and declarative import, output, target and replacement options, refresh flags, saved plan display, automatic and interactive approvals, destroy, cancellation and force-unlock. Checked both data and ephemeral output consumers against the upstream state fixture, including sensitive reads, the contents of consumer state and revocation. See [the client contract](../research/terraform-client-contract.md).
- **Code and data trust.** Verified that an earlier input no longer appears in later protected plan logs after changing or removing a sensitive variable. Protected runs report progress from bounded events. This does not make untrusted Terraform safe. Configuration and providers can read their inputs and prior state. Within a remote phase `terraform.workspace` is `default`. Use an explicit input for environment selection.
- **Identity refresh.** In one Terraform 1.17.3 saved-plan apply, AWS 6.75.0 and Google 7.46.2 used fresh synthetic credentials after a 3,675-second pause. The two provider processes remained alive across the original 900 and 3,600-second lifetimes. The isolated Linux AMD64 container had no external network. This exercises the local credential protocols. It leaves [the live qualification](../../apps/oidc-gateway/README.md) open.

#### Large outputs and rollback

Commit `2977c24` fixes a difference between reading a live upload and reading the same state back from storage. Counting string fragments from the network made valid JSON depend on where the stream split. Changing the serial from 9 to 10 during rollback could push a document over the token limit. The reader now counts decoded text in fixed segments. The 2 MiB and 150,000-token limits for root outputs still apply.

- Replayed seven cases near the limits through the Worker. Before the fix, one upload and five of the six attempted rollbacks returned HTTP 413. After the fix, all seven uploaded and rolled back. The resulting snapshots matched the expected bytes with the new serial. Repeating the request against the old head returned HTTP 409.
- Checked 420 generated cases plus one-byte reads, escaped surrogate pairs, malformed and truncated input, and size boundaries. Kept one [integration regression](../../tests/state/check.ts) that fails on the previous revision at rollback. This fix has local evidence only.

### Fresh installation and repair

- **Infrastructure with the stock providers.** At `2bcb273`, Terraform 1.17.3 ran the installer with Cloudflare 5.30.0, TFE 0.84.0 and REST API 2.0.1. A loopback server simulated Cloudflare, including the one-time token value, Worker metadata and Access redirects. The local service handled the actual organization import, 19 resource creates, setup revocation, state migration, browser approval and a clean remote plan. Both plans read all 19 simulated infrastructure resources and the permission groups using the stored token.
- **Lost credential.** Disabled the infrastructure token after the organization apply. Preserved the local digest and finished cutover without a Cloudflare request. An inactive-token check blocked reuse. Reviewed a saved Terraform plan for one new token and one write-only variable update. A replacement-only remote no-op preceded revocation. Removed the old binding, then verified a second no-op. Both state pushes checked the existing head, held a lock and advanced the same lineage. The first rehearsal flagged a force event. A second isolated run confirmed the [initial migration](../../infra/bootstrap/README.md#migrate-once) accounted for the sole force flag at serial 1. Neither repair used force. This exercise used the simulated Cloudflare API.
- **Trust changes.** At `744e01d`, Terraform rejected misspelled fields. The earlier build would silently enable a rule that the author meant to suspend, or omit an environment condition. A mixed map exercised a PR rule, a protected push, an exact reusable workflow and a disabled rule. Moved a [direct grant](../../infra/examples/direct-workspace.tf.example) in both directions. Each plan deleted the old binding before creating the new one. Only one rule remained. Both HTTP editors rejected invalid creates and edits, preserved the prior revision and refused stale updates.
- **Workload identity.** The [AWS example](../../infra/examples/aws-roles.tf.example) shares one issuer across two workspaces and four role audiences. The [Google example](../../infra/examples/google-roles.tf.example) uses phase-specific service accounts. Validated the pinned provider schemas, grant outputs, audience limits and combined manifest with local Terraform mocks. Live cloud validation remains open.

### Workspace settings and console

At `f3dfaee`, the [small organization](../../infra/examples/small-org.tf.example) imported the singleton and created 19 resources. A grant made in Chromium appeared as a removal in the next Terraform plan. Adding `remote_state_consumer_ids = [module.api_dev.id]` to the producer gave a clean plan. Verified the management warning with a stock provider, including on a 320-pixel screen.

The provider can delete a consumer before it removes the grant. This ordering first failed with an invalid workspace error. It now succeeds in one apply, followed by a clean plan. A mixed removal ignored an absent ID, removed the live consumer and left unrelated grants intact. Repeating it preserved the revision. Scoped admins could add or remove readable consumers but could not replace the entire list through the stock API. The browser rejected stale edits. A disposable property test checked the effective list after 550 steps in 27 generated histories, including deletion, moves, broad sharing and a return to private outputs.

On the same build, automated checks of the console covered 143 page and dialog states in both themes at 320, 360 and 1366 pixels. No selected axe rule reported a violation. Contrast was inconclusive in 34 states. Escape restored focus to the opener in 30 dialog checks. Separate Chromium exercises verified plan and apply log search, and 13 GitHub policy decisions including disabled rules, inherited grants, reusable workflows and token lifetimes.

### Worktree cleanup

A failed test driver left a stock `terraform login` callback listening after its owner exited. The launcher at `1770ab3` now waits for its process group before releasing the lease. Replayed the original exit code 39 before and after the fix. Only the earlier version left a listener. Three rounds of five concurrent launchers checked signal forwarding, graceful and forced stops, sibling isolation, exit status, released ports and scratch removal. An absent executable also cleaned up correctly. These one-off checks stayed outside the repository.

### Operator manual and first use

At `f3dfaee`, installed a clean source archive with the frozen lockfile and no prior builds. Copied both the HCL and login commands from the [Astro manual](../../apps/docs/README.md) in Chromium. Started `pnpm dev`, created `hello`, signed in with the stock CLI and approved the plan. The CLI and workspace showed `Hello from Terroir`. Verified the applied run, current state and cleanup of the temporary credentials and server.

The 19 guides, home and error page passed local link and layout checks at 11 widths from 320 to 1440 pixels. Automated axe checks found no violations of the selected WCAG A and AA rules on desktop and mobile in both themes. A full accessibility audit would require separate manual testing. Tested keyboard navigation, search, copy, mobile navigation, every run mode and all 72 sample GitHub claim and permission combinations. The copied workflow passed `actionlint` locally. Development and preview servers ran in separate worktrees. Both released their ports and scratch files on exit.

### Hosted

#### Release rehearsal at `1423f2a`

The Cloudflare CLI provisioned an isolated installation with the release code, a fresh database, seven actor namespaces and a Linux container. Access allowed only the designated account. Checked redirects for browser and WebSocket requests, public discovery and an invalid machine credential. No one signed in. The rehearsal used a temporary service team with no grants and a synthetic value in place of a Cloudflare management credential.

- **Organization.** Terraform 1.17.3 with `hashicorp/tfe` 0.84.0 and `Mastercard/restapi` 2.0.1 imported the single organization and created the 19 resources in the [small organization example](../../infra/examples/small-org.tf.example). The next plan was clean. Added a write grant on `api-dev`, a disabled GitHub rule on `api-prod` and a consumer of `core-network`. The next plan was also clean. The service team could use only `api-dev`. The same request returned HTTP 404 after the grant was removed, then HTTP 401 after credential revocation.
- **Remote execution.** Ran a speculative plan, saved a plan, read both text and JSON, then approved an interactive apply. Checked the hidden variable override, state list, outputs and serial 1. Applying the stale plan failed without changing state. A scheduled refresh ran once, 88 seconds after the first due slot, and reported a healthy workspace at the same serial. Destroy produced serial 2. A new apply fetched `hashicorp/random` 3.1.0, published serial 3 and produced a clean follow-up plan. Verified seven terminal runs, complete logs and ten completed Workflow instances.
- **Large state.** A 16 MiB root output hit the separate output bound and returned HTTP 413. The prior state stayed current and unlocked normally. Using 8 MiB of ASCII in `terraform_data.input` with a small output produced a 16,778,288-byte snapshot. Publication and digest verification succeeded.
- **Offline recovery.** Removed the public route, compute and actors before recovery. A temporary read-only credential needed one retry while it propagated. Reading an encrypted object without the customer key failed. [The recovery CLI](../../apps/cli/README.md) rejected stale heads, restored both current snapshots (1,686 and 16,778,288 bytes) with mode `0600`, and refused to overwrite an existing target. Both files matched independently recorded digests. Both local plans with `-refresh=false -detailed-exitcode` exited 0, including the one using an offline provider mirror. An owner did not independently review the audit head.
- **Cleanup.** Verified no pending execution or live container. Removed the temporary credentials, ten Access applications, deployment, registry tag, database, owned secret, all 338 objects and three buckets. Preserved the existing secrets store and verified the prior wildcard DNS record. Removed local credentials, working state, keys and test images. See [hosted timings](benchmarks.md#hosted-cli-rehearsal).

#### Earlier deployment and GitHub OIDC

An isolated installation used real Cloudflare Workers, Durable Objects, D1, R2 with customer-provided keys, Access policies, Workflows and a Terraform container. Tested sign-in redirects, machine paths, clean setup, two synthetic state checkpoints, offline recovery and teardown. The day-zero management test used 16 organization resources and synthetic infrastructure credentials. It reached a no-change plan. A private probe checked the managed issuer, account, subject, audience, 300-second lifetime and RS256 signature with the issuer's public keys. Fetching those keys from the probe itself failed, so the successful check used the public key set retrieved separately over HTTPS.

The only hosted CI was one approved manual GitHub Actions smoke and its single retry on an isolated ref.

1. The [first run](https://github.com/neekolas/terroir/actions/runs/49980982942) failed after Terraform planned a configuration without any external providers. The live encrypted store rejected a zero-byte lock object. A separate probe isolated that boundary. Commit `605ee17` represents absence explicitly.
2. The [retry](https://github.com/neekolas/terroir/actions/runs/49982500774) used a genuine GitHub identity, rejected elevated scope and completed the remote plan in 16.27 seconds. Its phase reported 4,583 ms of startup, 1,958 ms of binary verification, 1,355 ms of initialization and 2,860 ms of execution. This was a plan-only run.

Revoked the test grants and setup token. Removed the isolated ref, temporary workflow, sandbox hostname, Workers and probes, container application, registry tags, Workflow, owned namespaces, Access applications, database, bucket objects and buckets, and the temporary secret. The existing secret store was preserved. Platform logs and GitHub run history have their own retention. The genuine GitHub OIDC job was not rerun on later revisions.

At `248f5c7`, a separate disposable Cloudflare D1 database exercised the [fresh schema](../../apps/control-plane/migrations/0001_initial.sql). Running migration twice left one receipt. A pending automatic apply refused both deletion and a combined rename and assessment edit. Both succeeded after settlement. Foreign keys remained valid. Deleted the database and verified zero matching resources. This check created no Worker, route or Access application.

## Upstream suites

At `d41b4c3`, the orchestrator reran all 273 previously passing selections against fresh local installations. All passed again. The two failed assertions, two timeouts and one upstream skip below keep their earlier results. Each selector counts once, based on its latest valid run. A parent passes only when all selected children pass. Repeated attempts do not increase totals. Inventory includes unrelated tests. An unselected case gives no compatibility evidence. No upstream assertions were altered.

| Suite | Parents in inventory | Parents passing / selected | Excluded parents | Other unselected | Fixture-adapted selectors passed / selected | Unmodified selectors passed / selected | Named children passed / selected |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| go-tfe 1.112.0 | 565 | 111/113 | 36 | 416 | 110/111 | 1/2 | 401/402 |
| terraform-provider-tfe 0.84.0 | 796 | 137/138 | 8 | 650 | 136/137 | 1/1 | — |
| Terraform 1.17.3 cloud E2E | 17 | 11/13 | 4 | 0 | 25/27 | 0/0 | 25/27 |

**273 of 278 distinct selections passed.** The ledger contains 815 entries across 26 revisions through `d41b4c3`, including six early SDK launches that stopped before Go started. The consolidated run repeated 111 SDK selections, 137 provider selections and 25 CLI scenarios. SDK and provider selections are parent tests. Terraform selections name child scenarios. Counting only SDK children without named descendants gives 393 of 394 passing. The unchanged passing cases were `TestUsersReadCurrent` and `TestAccTFETeamToken_withNonexistentTeam`.

A group of 22 provider cases covered project changes, variable transitions, access presets, named and singleton tokens, ten simultaneous trigger resources, a real apply using `hashicorp/random` 3.1.0 and a run expected to fail at plan. All 22 passed at `8bb4ebc` and again at `a2f3a3c`. Another 23 passed at `b3eceb1`, including project, workspace, membership and variable imports, custom grants, tags and sensitivity changes. A separate 18-case SDK expansion initially failed five cases. All 18 passed at `f0d9627`. Nine configuration, run and workspace cases passed again at `4d6ac67`.

At `ee33e2d`, 32 of 33 more provider cases passed. They covered workspace links after a rename, wildcard and tag filters, team identity and custom grants, project listings, workspace settings and output consumers. The remaining case expected global sharing on creation. At `f3dfaee`, repeated four SDK cases for sharing and three provider cases for explicit consumers, clearing the list and import. All seven passed.

Only setup changed for adapted cases. A clean single organization replaced organization creation and destruction, local TLS replaced the target, and fixture lookup and cleanup used the isolated tenant. The Terraform cloud suite built its binary from the pinned source. Separate checks used the signed stock binary. Exact selectors and invocations were kept in the private sprint ledger. The repository contains no credentials or copied upstream suite.

### Failures, skips and limits

- The [go-tfe v1.112.0 historical output assertion](https://github.com/hashicorp/go-tfe/blob/v1.112.0/state_version_integration_test.go#L750) expects a plaintext sensitive value. The [current API contract](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-version-outputs) redacts it in lists. Terroir returns `null` and checks access before returning individual details. The original assertion failed. Pagination passed. `TestRunsCreate_MinimalRefresh` is unconditionally skipped upstream.
- The [provider's consumer test](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/resource_tfe_workspace_test.go#L2081) expects a new workspace to have `global_remote_state = true` when omitted. Terroir follows the [workspace creation API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#create-a-workspace) and defaults to `false`. The first step failed twice. Explicit consumer, project and organization sharing passed separately.
- Two [Terraform v1.17.3 cloud scenarios](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/cloud/e2e) timed out. The tag migration test waits for a prompt that differs from the [pinned CLI wording](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/command/meta_backend_migrate.go#L962). The variables test waits for plaintext CLI overrides that Terroir protects. Separate stock checks verified tag migration and final values. They do not change the two upstream results.
- A tags-to-name migration failed once during creation of its third workspace. All eight subsequent attempts passed with unchanged assertions, including the final run at `d41b4c3`. The initial failure remains unexplained. Six SDK launches failed before running Go tests and passed after correcting offline toolchain setup. During consolidation, one provider launcher also stopped before invoking Go. It produced no test record. Supplying the two local Go cache paths let all 22 cases in that batch run.
- Excluded incompatible multi-organization setup assertions, deferred features, stale interactive prompts and diagnostics that accept either outcome. See the [v1 inventory](../architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory) and [verification policy](testing.md).

## Independent code review

Five Fable 5.2 readers each inspected one area at `65bffbe`. A separate verifier checked the reports against source. Two reports covered the same bootstrap credential problem. The 31 distinct concerns comprised 18 confirmed defects, five gaps in verification, seven unproven claims and one refuted claim. Of the 23 confirmed findings, eight were major and 15 minor. The table records the subsequent work. The review itself was static.

| Finding | Change or decision | Witness |
| --- | --- | --- |
| CLIENTS-1, 5, 8 | Serialize notifications, coalesce pending refreshes, let snapshots make progress and preserve the command palette | Observed out-of-order delivery before the fix. Repeated 20 concurrent histories with four subscribers. Chromium published during an update burst |
| CLIENTS-2, 7 | A schedule claim records its revision and policy. Only automatic errors consume the budget. A manual check cannot reset it | Ran 71 synthetic requests through the runtime and checked automatic approval before and after run attachment |
| CLIENTS-3 | Serve the authorized organization queue and capacity | A locked saved apply previously exited with a CLI error even though the server applied. Stock 1.17.3 now follows the held run to completion. Exercised paging with 205 active runs and 5,000 closed rows |
| DELIVERY-1, 6 | Retry safe reads and fresh exchanges within the original scope. Reconsider approval only after an explicit maintenance refusal. Restrict the post hook to active speculative work | Used the packaged Action. A 503 then 202, 2,064 ms apart, produced one confirmation and one mutation. Checked lost replies and post-hook state separately |
| DELIVERY-2 | Pin the installation identity. Reject an in-place owner switch or unsafe change of placement | Tested individual edits, complete mocked roots and initial state transfer. The [first infrastructure apply](../../infra/bootstrap/README.md) pins the installation |
| DELIVERY-4 | Distinguish a temporary exchange failure from a denied grant | Exercised AWS and Google credential endpoints on loopback. No claim about a particular SDK's retry behavior |
| IDENTITY-1 and DELIVERY-5 | Keep bootstrap management disabled until the final run preflight. Keep checking the approving owner and token delegation | A queue-triggered bootstrap apply updated its own rule then created a token. A clean repeat plan followed. Prior revocation before confirmation or before preflight prevented the change |
| EXECUTION-1, 3, 4, 5 | Preserve explicit deferrals, bound interrupted preparation, detect runner exits and inspect ambiguous sends | The [queue property and restart case](../../tests/admission/queue.test.ts) use SQLite. Exercised 32 additional fault cases against the three actors with simulated transport. Each of three deliberate implementation errors triggered a test failure |
| IDENTITY-2, 4, 5 | Persist an intent before exchange. Use a fresh identity on re-invite. Drive the real PKCE handler | Eight injected exchange failures, two deliberately incorrect implementations and the [identity tests](../../apps/control-plane/src/identity/lifecycle.test.ts) |
| IDENTITY-6, 8 | Reject a stale rename and honor both organization manager permissions when moving a workspace | Stale editor conflict and 6,400 permission comparisons |
| STORAGE-1 | A validated later checkpoint can displace a stalled write. Preserve earlier bytes for recovery | Six injected storage failures, actor restarts, four late completion timings and an 18-ticket backlog. Verified replay with the pinned SDK |
| STORAGE-4, 5 | Extend the [offline reader check](../../apps/cli/src/recovery.test.ts) across version boundaries. Verify recovery and stream limits separately | Checked tampered receipts, two deliberate implementation errors, 1,001 stream splits, spill, rollback and interrupted publication |

**Other reports.** The following behavior was investigated without counting it as a confirmed defect at the reviewed revision.

- EXECUTION-2 concerned the grace period. A process-level test exposed lost recovery bytes at 15 seconds. Extended the grace to 45 seconds, with immediate escalation on force, and tested nine shutdown histories.
- CLIENTS-4 and 6 concerned the one-time credential display and repeated audit events. A reconnect now hides the credential until the same principal is verified. Denial clears it. Two reads loaded the Variables page. Six unchanged polls added zero reads to the audit history, down from twelve. A change produced two new reads.
- IDENTITY-3 and 7 concerned policy. Clarified the shorter lifetime of group grants and the effect of moving between projects on shared outputs. Previously copied values can survive in consumer state.
- STORAGE-2 and 3 concerned replay and publication. Retain the original receipt for an identical declaration and indicate whether it is current. Keep the publication barrier through audit acknowledgement. Exercised reply loss and recovery.
- DELIVERY-3 was refuted. The absent-workspace route already returned the expected 404 detail. The local bootstrap migration also exercised it.

### Verification after the fixes

An independent review of the changes through `d687029` identified two additional bugs and one gap in the retained tests. Both failures reproduced locally. Checked the changes together at `dafb654`.

- **FABLE-FIX-1.** A workspace variable could change while a provider initialized. The approved bootstrap plan still ran. After `9aa6e7f` every apply rechecks the saved plan and current authority immediately after initialization. A delayed preflight with a changed variable stopped before an apply or token creation. A separate run with unchanged inputs updated the queue rule, created its authorized token and returned a clean follow-up plan.
- **FABLE-FIX-2.** Losing the reply to a committed GitHub exchange could incorrectly record a replay denial. At `7601f3d` an unacknowledged batch returns 503 and leaves the intent open. A confirmed duplicate returns 409. Checked 14 injected histories and 100 generated groups. Local Workers received six groups of four simultaneous deliveries. Each group produced one grant and three denials with matching audit events.
- **FABLE-FIX-3.** The [SQLite actor test](../../tests/admission/queue.test.ts) now completes two overlapping checkpoint writes in both orders and recreates the workspace actor between operations. Only the higher serial committed. The earlier bytes became a single staged version. Four intentional implementation errors triggered failures in this test. The simulated storage outage is separate from the earlier real object-store checks.

### Fresh-install reviews

One five-reader review and four focused follow-ups covered the new installation model and subsequent fixes. Each had a separate verifier. The review targets were `47026a4`, `a2f3a3c`, `b3eceb1`, `27908e0` and `2bcb273`. The [state machines](../architecture/10-state-machines.md) define the durable decisions.

| Boundary | Evidence after correction |
| --- | --- |
| First grant and dispatch | Reopened the workspace after losing the grant reply. Maintenance and deferred work kept their original clocks. A late preparation could no longer start the runner. |
| Approval and recovery | A waiting ordinary plan held its place against rollback. Losing a transfer reply preserved the published deadline. Delayed recovery after 74 simulated days discarded expired plans without double execution or an extra schedule failure. Seven deliberate faults in the transfer paths failed the tests. |
| Schedules and deletion | Five days without a first apply consumed no failure allowance. A manual check still reported the missing input. Replayed deletion and automatic approval in both orders. Only a settled policy allowed deletion. |
| History and configuration | Lost a run index reply across a 200-entry rollover. The run appeared once. Exercised three invalid creation flags, an interrupted local transaction and a lost configuration reply. A rejected request left the workspace pristine. A committed history entry and its workspace reference stayed in sync. |
| Saved plans | A proposed restriction on provisional versions contradicted the [configuration version contract](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/configuration-versions). Applying a newer saved version promotes it. Applying an older one changes the drift baseline and preserves the newer API default. Verified seven runs across two workspaces. The property test caught a deliberate reversal of the two defaults. |
| Operator handoff | Verified three CLI logins against distinct consent labels and revoked one exact credential. Owner verification after recovery preserved the later state. Documented the HTTP backend's `terraform.workspace` behavior and exercised one configuration in two target environments. |

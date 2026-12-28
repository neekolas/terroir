# State machines

A run has a user-visible status. It also has a queue position, a runner receipt, possibly a state upload, and a history of authorization decisions. These have different owners and lifetimes. **A terminal run does not prove that the workspace is safe to write.** Inspect the recovery fence and publication status too.

This is the implementation map. [Chapter 09](09-implementation-contracts.md) defines the requirements. Prefer a guarded row update or a pure transition function at the owner of each decision. Do not add a parallel status field to describe a state already determined by a unique row, an immutable marker or a time bound.

| Question | Consult | Why the other signals cannot decide it |
| --- | --- | --- |
| Can this phase start? | [Run decision](#run-and-workspace), [workspace grant](#admission-and-recovery), pins and live permissions | A Workflow event can be delivered twice |
| Did this attempt already execute? | [Durable receipt](#runner-and-credential-lifetimes) and daemon result | A lost network reply proves nothing about execution |
| Can another writer proceed? | [Lock, recovery generation and publication fence](#state-writes-and-archive-publication) | A stopped job or an unlocked browser view cannot resolve uncertainty |
| May the GitHub job exit? | [Action observer](#job-handoff) | The job ends before a person approves a manual run |
| Which state may be restored? | [Committed chain and independent proof](../../apps/cli/README.md) | Staging a valid object never makes it current |

## Installation and upgrade

[New installations](../../apps/docs/src/content/docs/start/install.md) have a cloud backend from initialization. On every resume compare the target, release and configuration with durable evidence. A local file alone cannot prove a remote write.

| Installation transition | Required evidence |
| --- | --- |
| New → prepared | Nonsecret target and release lock, generated Terraform project |
| Prepared → provisioning | Account, hostname, owner and any custom domain's zone reviewed, temporary deployment grant, confirmed preview |
| Provisioning → deployed | Identified resources and vault bindings, key fingerprint, protected hostname and working machine paths |
| Deployed → first run | Verified owner, reserved workspace, empty initial head, pinned configuration and admission record |
| First run → verifying | Owner-approved apply, committed state, published marker, unlocked workspace |
| Verifying → managed | Clean normal remote run for the approved configuration |

A lost response resumes the original operation. Preserve uncertain receipts and partial checkpoints for explicit recovery. [Legacy installations](../../apps/docs/src/content/docs/operations/legacy.md) retain their local backend and private receipts until their original cutover. The [service](../../apps/control-plane/src/upgrade.ts) owns the live maintenance revision and upgrade.

| Transition | Required evidence |
| --- | --- |
| Online → draining | Owner, managed bootstrap workspace, target version and release digest |
| Draining → core | Complete scan, no blockers and unchanged maintenance revision |
| Core → configuring | Target API running, pinned configuration digest and settled workspace |
| Configuring → configuring | Explicit retry after a failed run, recovery checks and a new operation ID |
| Configuring → verifying | Approved bootstrap run, committed state, unlocked workspace and release-matched gateway manifest |
| Verifying → online | Expected gateway version and digest, no stale grants and unchanged maintenance revision |

A timeout leaves maintenance in place. Resume with the same owner, target and private directory. Offline core repair requires a matching deployment receipt and explicit retry. See [upgrade recovery](../../apps/docs/src/content/docs/operations/upgrade.md#resume-after-interruption).

## Run and workspace

[RunDO](../../apps/control-plane/src/runs/actor.ts) persists the result of [nextRun](../../packages/domain/src/run.ts). Invalid events yield no next state. Timestamps and alarms are persisted with the transition. A Workflow starts a phase by receipt. Alarms inspect the same attempt after a lost response. Approval is idle in the actor and requires no open HTTP connection or running container.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> planning : plan admitted
    planning --> planned_and_finished : speculative or no apply
    planning --> planned : manual approval needed
    planning --> planned_and_saved : save a plan
    planning --> confirmed : authorized auto-apply
    planned --> confirmed : approve before expiry
    planned_and_saved --> confirmed : approve and rejoin queue
    confirmed --> applying : admission + pins valid
    applying --> applied : successful result
    planned --> Stopping : discard or expire
    planned_and_saved --> Stopping : discard or expire
    pending --> Stopping
    planning --> Stopping
    confirmed --> Stopping
    applying --> Stopping
    Stopping --> discarded
    Stopping --> canceled
    Stopping --> force_canceled
    Stopping --> errored
```

`Stopping` is the durable stop decision, not a public status. Closing admission invalidates executor authority. A graceful cancel records the request time and immediately closes execution authority. If the runner is still planning or applying after 30 seconds, an admin can force a stop. This local grace period implements the [Runs API prerequisite](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/run#forcefully-cancel-a-run). A timed out executor has its own deadline. A plan with an unverified stop remains in closing and blocks deployment. A late success cannot win. Terminal records never become executable again. Stop verification and a single retry link can still be appended. A fresh retry has its own plan and ID. The [CLI wire projection](12-terraform-client-contract.md#cli-projection-for-a-forced-stop) preserves failure exit codes.

| Decision | Guard | What survives a restart |
| --- | --- | --- |
| Accept a run | Resolve workspace, permission, uploaded configuration, mode, options and recovery generation | Immutable input references, encrypted overrides, creator, policy, plan and apply receipt IDs |
| Start a phase | Reauthorize the principal. Check the workspace grant, current head, generation, variable revision and cloud grant epochs | The dispatched receipt, phase and token hash. A duplicate start inspects that receipt |
| Finish a plan | A speculative plan cannot apply. A saved plan parks without a writer lease. A normal apply-capable plan transfers its FIFO position | Saved plan, configuration and provider lock digests, Terraform version, platform, image and pinned state |
| Confirm | Recheck permission, pins, stop decision, deadline and optional comment policy. Bootstrap requires an owner and explicit consent for service token changes | One approver decision captures any token delegation. The apply checks pins at dispatch and again after initialization before starting Terraform |
| Finish | Record the phase result, settle its workspace claim, publish decisions and notify automation | Terminal status, timestamps and retryable publication work. Replaying a completion cannot authorize another apply |

A new run durably sets `pendingCreateEvent`, and a successful plan awaiting review sets `pendingPlanEvent`. [Decision publication](../../apps/control-plane/src/runs/actor.ts) retries the same event ID and original finish time even if approval already advanced the run. A missed audit reply cannot produce another approval. At planning, handoff and dispatch check the current admission, including the GitHub subject and rule where applicable. The automatic trigger decision can be downgraded to manual before approval. A changed destination after automatic approval prevents dispatch.

### Phase dispatch

Each plan and apply has its own [dispatch receipt](../../packages/domain/src/dispatch.ts). The receipt records how far the handoff has progressed. The run owns the decision to stop and the phase result. The workspace owns the queue position.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> granted : workspace admits the receipt
    granted --> preparing : Workflow claims it
    preparing --> deferred : workspace explicitly yields the slot
    deferred --> preparing : alarm obtains a fresh grant
    preparing --> bound : workspace binds the executor
    bound --> sent : save before calling the runner
    sent --> [*]
```

The first grant starts a two-hour clock. A new preparation gets at most three minutes and must finish before that original grant expires. While deferred the run stays `pending` or `confirmed`. The alarm rechecks the workspace, authority, policy and pins under the original approval. A Workflow replay cannot resume a deferral.

Binding moves the phase to `planning` or `applying` and starts its execution clock. Until `sent`, the earliest of all three deadlines wins. After `sent`, the execution clock continues from binding. A lost reply permits inspection and stopping only. [Startup and lost replies](04-workflows-runners-and-streaming.md) covers runner recovery. The [deadline property](../../packages/domain/src/dispatch.test.ts) and [restart test](../../tests/admission/queue.test.ts) exercise these boundaries.

### Admission and recovery

[WorkspaceDO admission](../../apps/control-plane/src/state/admission.ts) enforces the following edges in SQLite. Repeated reads or lease renewals can leave a row unchanged.

```mermaid
stateDiagram-v2
    [*] --> waiting : enqueue
    [*] --> closed : cancellation arrives first
    waiting --> granted : eligible
    granted --> waiting : lost eligibility
    granted --> dispatched : fence and bind
    dispatched --> reserved : transfer the writer to a new apply receipt
    reserved --> granted : approved and eligible
    reserved --> waiting : approved during a deployment pause
    reserved --> closed : discarded or stopped
    reserved --> expired : decision and delivery grace elapsed
    expired --> closed : run settles the decision
    dispatched --> closing : revoke phase authority
    waiting --> closed
    granted --> closed
    dispatched --> closed
    closing --> closed : settle stop
```

* A transfer preserves the position, writes a tombstone for the old plan and binds a **different** apply receipt to that exact plan. The workspace fixes the decision deadline in this transaction. A retry returns the original deadline. A five-minute margin lets a decision made just before expiry reach the queue without extending the time to approve. The holder remains visible and blocks rollback, including when the approved apply must wait for a deployment.
* An expired reservation releases the writer immediately. Its apply receipt preserves the original run, plan and deadline until the run closes it. A delayed acknowledgement can arrive after the plan tombstone is collected. Discard that plan without starting an apply, reopening the slot or counting a schedule failure.
* Speculative readers cannot transfer. Expired or canceled receipts cannot reopen. A first delivery must be less than 65 days old. Tombstones last at least 66 days so garbage collection cannot make a duplicate look new.
* A workspace grants up to [25 speculative or saved plans](../../apps/control-plane/src/state/admission.ts) at once, in order. A canceled plan counts until its runner has stopped. A plan keeps that grant if dispatch defers it, because its start deadline is already running. The other plans poll until a place is free.
* The first non-speculative waiter owns the next turn. A lock, unresolved interruption, unpublished head or deployment barrier can prevent progress. A dispatched apply cannot become available solely because its timer fired. A parked saved plan rejoins FIFO and can fail as stale.
* A provider can change infrastructure before writing any state. An uncertain apply blocks writes and invalidates old plans even if head and serial are unchanged. Record the receipt, head and stop evidence. Verify termination and account for already issued credentials. An unreachable runner is not evidence of a stop.
* After a verified stop an authorized operator can adopt a usable checkpoint under a new fence, explicitly reconcile without changing state, or acknowledge the warning and request one fresh plan. Check the expected head and interrupted receipt atomically. Workspace admins or owners may resolve ordinary incidents. Only owners may resolve bootstrap. The adoption path publishes a new version. Manual reconciliation does not prove a checkpoint existed.

### Runner and credential lifetimes

[RunnerDO](../../apps/control-plane/src/runner.ts) uses the [attempt reducer](../../packages/runner-port/src/attempt.ts). Claim synchronously before startup. `starting → dispatched` is durable **before** the execute POST. Only a proven pre-dispatch failure can finish directly from starting. A dispatched attempt can finish from the observed daemon result. A lost POST reply leads to inspection, never a second POST. A missing attempt can be stopped before it starts. Stopping is irreversible and only termination evidence completes it.

The [daemon](../../containers/tf-runner/src/main.ts) deduplicates by receipt inside the container. Running can finish normally or enter stopping and then stopped. A cancel before execute leaves a tombstone. The daemon's process map cannot replace the durable dispatch record. Only the original relay proof may use the bounded recovery channel while closing. It can stage evidence and cannot promote it. A log sink outage marks output incomplete without interrupting a live apply.

| Timer | Default | Effect |
| --- | --- | --- |
| Waiting in the queue | 24 hours, renewed on an admission poll | Only a receipt that has never been granted can renew its wait. A transferred apply holds its position through the approval window |
| First grant | 2 hours | The workspace records the grant atomically with its time. A lost reply, deferral or restart cannot extend it. An apply's clock starts at first eligibility after approval |
| Workspace binding | One timestamp per dispatched receipt | A duplicate reply carries the original time. Startup and execution share this clock |
| Preparation and startup | At most 3 minutes each | Bound preparation from claim and startup from workspace binding. Earlier applicable deadlines win. Only a proven pre-dispatch failure excludes effects |
| Manual decision | 7 days, configurable from 1 to 30 | Expiry discards the plan. Self-approval is allowed for an authorized user |
| Plan / apply | 60 / 120 minutes. Apply is configurable from 1 to 1,440 | Deadline requests a stop. A five-minute outer margin bounds phase credentials and recovery transport. Closing revokes normal authority earlier |
| Signed log read | Three hours. For an unfinished apply use the larger of three hours and the timeout plus one hour | A reader may fetch a fresh phase URL. Recheck current authority on each read. No link extends the retention period |
| Closed outputs of a run | 30 days, configurable | Mark expired before deleting logs and saved-plan artifacts in batches. Keep recovery evidence, active references, state and audit history |

### Job handoff

The [Action observer](../../actions/terroir-run/src/lifecycle.ts) can miss intermediate run transitions. Each poll is interpreted against the job's own mode.

| Job | Observation | Decision |
| --- | --- | --- |
| Speculative | Finished without an apply | Success. A confirmable or applied result is inconsistent and ends incomplete |
| Manual | Reviewable plan, approval in progress or applied | Publish the result and link. The job can finish without an apply |
| Automatic | Reviewable plan with confirmation available | Enter `applying` before sending the approval. Follow the existing run |
| Applying | Approval POST returns 503 with `X-Terroir-Admission: paused` before dispatch | Return to automatic observation. Wait and re-read the same run and plan before another decision |
| Applying | Stale approval prompt | Continue polling. Do not approve again |
| Any | Error, cancellation or discard | Fail with the terminal outcome |
| Any | Deadline, unrecognized status, lost confirmation reply or inconsistent result | Mark incomplete. Keep the known run link and inspect it before another job |

Transient reads and exchanges have a [bounded retry budget](08-github-actions-and-inbound-oidc.md#3-run-action-lifecycle) inside the job deadline. Every exchange requires a fresh proof. Renewal must preserve the original subject and workspace. Only an explicit maintenance refusal can reopen an approval decision. An unmarked 503 or lost reply ends the job as incomplete. The cancellation hook uses saved state only for an active speculative plan. A completed manual handoff survives the job. A changed trust rule can still invalidate a later confirmation. See [the workflow guide](../../actions/README.md#read-the-result).

## State writes and archive publication

[State actor](../../apps/control-plane/src/state/actor.ts) owns the current head and lock generation. The [streaming path](../../apps/control-plane/src/state/stream.ts) moves bytes. A client lock is bound to its authenticated holder and generation. Unlock or force-unlock fences outstanding uploads even if the same user immediately locks again. An executor needs the exact dispatched apply receipt. An HTTP backend lock is subordinate to it.

```mermaid
stateDiagram-v2
    [*] --> pending : reserve ID and expected head
    pending --> writing : validate stream and bind digest
    pending --> expired : unused reservation
    writing --> displaced : higher validated serial in same apply
    displaced --> staged : earlier bytes present
    displaced --> aborted : absent after grace
    writing --> publishing : commit head and outbox in SQLite
    writing --> staged : refused or emergency backup
    writing --> aborted : no object after fencing late writes
    publishing --> published : immutable metadata and commit marker
    staged --> published : refusal evidence only
    aborted --> published : authenticated abort evidence only
```

Only the commit edge changes the head. Recheck holder, permissions, generation, lineage, serial and expected head. Deduplicate an identical upload within its original generation. Replaying a forced write cannot move the head back. A rollback or adoption writes a new serial and preserves the source. A valid raw checkpoint is independent of auxiliary show JSON. A backup with missing lineage or an oversized output projection can be downloadable but ineligible for adoption.

Each reserved object has a wrapped key bound to its bucket, key and exact bytes. The immutable envelope can exist before the body. Alarms reconcile incomplete writes and retry the outbox. Keep publication fenced until the required marker exists. The [offline reader](../../apps/cli/README.md) checks a continuous authenticated chain against an independently known head. Missing or contradictory evidence stops recovery. Neither the newest object name nor a valid decryption is a commit.

The [maintenance alarm](../../apps/control-plane/src/state/actor.ts) retries the committed head first, then rotates bounded pages of pending writes, outbox work, aborts, auxiliary failures and scratch objects. A blocked first page cannot starve every later item. A late body found after expiry can become staged evidence. A missing body after the grace period can be fenced as aborted. An alarm can never choose a new head from expired bytes.

Log protection is an independent, monotonic decision. The [workspace](../../apps/control-plane/src/state/admission.ts) records protection before a sensitive apply can mutate anything. A checkpoint containing sensitive metadata also turns it on. Existing state without a recorded policy defaults to protected. Removing a variable or rolling back does not prove old values have gone. The [runner](../../containers/tf-runner/src/phase.ts) streams progress and [masks known secrets](04-workflows-runners-and-streaming.md#7-one-byte-stream-per-phase) before releasing details. [Display of a saved plan](../../apps/control-plane/src/runs/display.ts) has separate state-read authorization and a limited redacted renderer. Raw state and machine-readable plans are confidential.

## Configuration, directory and automation

| Owner | Lifecycle and invariant |
| --- | --- |
| [Configuration](../../apps/control-plane/src/runs/configuration.ts) | Reserve → upload → publish digest → optionally queue by deterministic ID. A reservation expires in 15 minutes. Reads cannot renew it. Automatic dispatch expires 15 minutes after acceptance. Repair publication after that deadline without starting a run. A repeated PUT must agree on bytes. Only creation returns the upload URL |
| [Directory](../../apps/control-plane/src/directory/store.ts) | A revision guards rename, move and deletion. Browser dialogs submit the revision originally displayed. A stale snapshot requires another review. Delete reserves a token, fences the actor and removes the directory row. A conflict releases the reservation. A lost acknowledgement resumes with the same token. Project moves clear project-bound gateway grants and direct GitHub trust. A move is refused while an apply is dispatched, stopping or not confirmed as stopped, and [cancels all other pending runs](../../apps/control-plane/src/directory/moves.ts) after it commits. A run records the project that queued it and compares it before each phase, before Terraform applies and while it waits for approval, so a lost cancellation cannot start work in the new project |
| [History index](../../apps/control-plane/src/runs/references.ts) | New → reserve an append position → compare and publish → acknowledge. Only a committed full page can roll over. A lost reply checks the same ordinal in the immutable earlier page before appending. Capture one head per workspace per request and address each full page by its final ordinal |
| [Output sharing](../../apps/control-plane/src/directory.ts) | Explicit consumers, current project or entire organization. Broad sharing clears named grants. A return to explicit mode starts empty. Browser replacement requires the reviewed revision and the complete visible prior set. API replacement requires organization-wide workspace management. Deleting a consumer cascades its grant. Removing it again succeeds and a no-op preserves the revision. A project move changes effective sharing on the next access |
| [Variables](../../apps/control-plane/src/variables/resolve.ts) | Create, replace, change metadata or delete by revision. A description edit preserves a write-only value. A new key, category or HCL setting needs a new one. Attachment updates depend on the winning set revision. A changed effective revision invalidates a plan. Decrypt only for the live phase |
| [Schedule](../../apps/control-plane/src/automation/lifecycle.ts) | Idle → claim earliest UTC slot → dispatch → observe run → complete by matching slot. Scheduled wins a tie. Only its cursor advances. A crash resumes pending work before examining the next slot. Count five consecutive automatic errors on the current policy to pause. Ignore cancellations, discards, expiry and superseded policy outcomes. Manual checks can update evidence but leave the streak alone. Skip empty slots before the first apply. A manual check without a baseline returns 422. A pending scheduled auto-apply excludes policy changes and workspace deletion in either order. A partial apply suspends automatic approval until a full apply succeeds. A run that loses its approval keeps the slot as an ordinary scheduled plan. Pausing preserves a manual approval, its lease and the failure count. Resuming resets the streak. Preserve known drift evidence on failure |
| [Run trigger](../../apps/control-plane/src/automation.ts) | Successful state change → unique edge and upstream delivery → two-minute lease → acknowledged or delayed. Expired leases can be reclaimed. After five failures expose an explicit retry. Keep the original run key. A manual retry, a changed destination or a partial apply of the destination requires approval |
| [Deployment](../../apps/control-plane/MAINTENANCE.md) | Open → draining → ready → open. The same persisted revision must cover every clean page. New admissions check the primary gate inside the actor barrier. Existing writers can checkpoint, stop and release. Errors, partial scans and unverified stops block deployment |

### Which configuration a run uses

Validate all request flags before reserving a configuration. The [workspace actor](../../apps/control-plane/src/state/actor.ts) assigns creation order before the first manifest write. Once the manifest is readable, a single transaction publishes the history entry and any change to the current version. A lost reply leaves them in sync. A retry or a slower upload cannot replace a newer eligible version. Speculative work changes none of these references.

| Reference | Advances when | Read by |
| --- | --- | --- |
| Current | An ordinary reservation becomes readable, even if its archive is pending. A successfully applied provisional version also qualifies if newer. | Workspace `current-configuration-version` |
| Available | An ordinary upload is published or a provisional version is applied. Choose the highest eligible creation number. | Public run creation with no explicit version |
| Applied | The current dispatched apply succeeds. Commit under that receipt before releasing the writer, even for an older saved plan. | Browser reruns, drift, scheduled runs and triggers |

For example, plan B and save it, then upload C. Applying the saved plan makes B the drift baseline. The API still shows C and uses C by default. Pass an explicit version to run a particular archive.

The provider treats one missing-configuration error as a successful destroy. A [workspace](../../apps/control-plane/src/state/actor.ts) must prove it is pristine before emitting it. A reservation or unconfirmed archive is evidence of work. Separately, an absent or zero-byte provider lock on a valid built-in-only plan pins the empty digest with no artifact key. A missing object for a nonempty lock fails verification.

## Identity, delegation and audit

* [Membership and tokens](../../apps/control-plane/src/identity/lifecycle.ts) use conditional SQL. Invited users bind to a verified Access subject. Active members can gain or lose admin privileges. Removal disables the identity and removes direct memberships, tokens, pending codes and the [agent policy](13-agents.md). An explicit re-invitation assigns a new member ID. Owner status derives from configured email. Group and direct team membership have independent lifetimes.
* [CLI login](../../apps/control-plane/src/identity/oauth.ts) verifies Access and consent, then issues a hashed, single-use PKCE code for 60 seconds. Redemption consumes the code. OAuth and CI exchanges record an audit intent before consuming proof. Completion failure leaves an unknown outcome without withholding a committed token. A bad verifier or a lost token response requires a new login. API tokens are returned once. Singleton rotation invalidates the old bearer. If the response is lost, inspect token metadata and rotate deliberately. Never recover plaintext from storage.
* [CI](../../apps/control-plane/src/identity/trust.ts) verifies the GitHub proof and [matches policy](../../packages/oidc/src/index.ts) before issuing a credential. The same transaction consumes the JTI and writes the token hash. A lost batch acknowledgement leaves the audit intent open and returns 503. Only an acknowledged duplicate returns a replay denial. A new exchange requires fresh proof. A parked run can outlive a job. Authorization still depends on the live subject, rule revision and workspace. Job completion never approves a run.
* [Bootstrap apply](../../apps/control-plane/src/runs/actor.ts) goes from owner-approved to dispatched with management disabled. After initialization the authenticated runner rechecks the source rule, grant and pins, then activates management for that exact receipt. Until closure the provider rechecks the owner and scope. This allows the approved apply to update its own queue rule. A new job or plan still needs a live match. See [continuation checks](05-auth-rbac-and-oidc.md#65-revocation-and-live-views).
* [Gateway](../../apps/control-plane/src/gateway/grants.ts) goes from disabled to a reserved epoch with null digest, then enabled only after a successful exchange against the deployed manifest. A changed digest is stale. Revocation or a workspace move deletes the epoch. A stale probe cannot reactivate it. Check the pinned epoch and live receipt at issue and refresh. Revocation cannot recall an already exchanged cloud credential.
* [Installation](../../apps/docs/src/content/docs/start/install.md) starts with remote state. Never recreate an initial run to retry a failed acknowledgement. Management credentials exist only for the authorized bootstrap phase.
* [Audit](../../apps/control-plane/src/events.ts) stores mutation intent before calling the handler. Completion moves the intent to pending in one transaction. After five minutes a stranded intent records an unknown outcome. Run decisions use a durable run outbox. Seal a fixed batch before archiving it and its stable-ID receipts. Delete pending rows only once the archive exists. Replays check pending rows and archived receipts.

## Live views

The [directory sync reducer](../../apps/web/README.md) processes connection, watermark, snapshot, invalidation, gap, disconnection and denial. A new generation discards stale HTTP completions. The hub sends sequence numbers. Clients reread authorized views. No entity names travel on the socket.

[Log subscriptions](../../apps/control-plane/src/runs/log-socket.ts) have a separate authorization check and byte cursor. Ready → awaiting acknowledgement → ready allows one outstanding binary frame. ETX ends delivery. Reconnect and signed HTTP fallback retain the cursor and UTF-8 decoder. Check access again after reading storage and before sending. A bad acknowledgement closes with 1008. Revocation closes with 4003. Expiration of logs never grants a retry.

## Verify a change

Run `pnpm test` for shrinking histories over the run, queue, runner, scheduling, identity, trust, browser and stream transitions. Run `pnpm integration node tests/state/check.ts` for real TLS and workerd state histories. Pass the printed seed and shrink path to replay a failure. The admission test runs production SQLite transitions with a small in-memory host adapter. It cannot establish runtime scheduling, network delivery or eviction behavior. Use [integration and hosted checks](../testing.md) for those. A property is worth retaining when a plausible broken transition yields a small reproducible counterexample.

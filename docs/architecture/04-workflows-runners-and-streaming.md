# 04 — Workflows, ephemeral runners and log streaming

A remote run can outlive the CLI, a GitHub job, a Workflow and both of its containers. **RunDO owns the decision to advance. WorkspaceDO owns permission to write state. RunnerDO owns one execution attempt per phase.** To diagnose a stalled run, check all three records.

Use the [implementation contracts](09-implementation-contracts.md) for the rules to preserve, [state machines](10-state-machines.md) for transitions and [client contract](12-terraform-client-contract.md) for wire behavior.

## 1. From a configuration to a run

A [configuration version](../../apps/control-plane/src/runs/configuration.ts) belongs to one workspace. Creation reserves a signed upload destination for 15 minutes. The service checks the archive and records its SHA-256. A repeated upload must contain identical bytes. [Publication](../../apps/control-plane/src/runs/configuration-store.ts) can resume after a lost reply. Automatic queuing uses a deterministic run ID and a separate 15-minute window after upload. Later repairs can finish publication without launching stale work. With `auto-queue-runs=false` the client creates the run explicitly.

The [runs API](../../apps/control-plane/src/runs.ts) accepts an explicit configuration version. Otherwise the public API uses the newest eligible version by creation order. Publication makes ordinary uploads eligible. Successful apply makes a provisional version eligible. Speculative versions never qualify. Browser reruns and automation use the **last successful apply**. Until the first successful apply, automation has no baseline.

[Admission](../../apps/control-plane/src/runs/admission.ts) records the creator, configuration, options, sealed variable overrides, workspace recovery generation, Terraform version, working directory and two different receipt IDs. Reuse `Idempotency-Key` when retrying a create request. Its scope includes the principal and workspace. [RunDO](../../apps/control-plane/src/runs/actor.ts) saves the pending run, arms an alarm, requests a plan slot and indexes the run before acknowledging creation.

| Request | Authority | Workspace behavior |
| --- | --- | --- |
| Speculative or `plan-only` | `plan` and workspace policy for client requests | Reads a pinned snapshot outside the writer queue. Up to 25 plans outside the queue run at once per workspace. Others wait. Success ends in `planned_and_finished`. |
| Ordinary run | `queue`, plus `apply` for automatic approval | Joins FIFO. If apply is needed, transfer the plan's position to the apply receipt and close the old receipt. The workspace reserves the writer through review and returns the same decision deadline on replay. |
| `save-plan` | `queue`, then `apply` to confirm | Plans outside FIFO, releases its slot and parks as `planned_and_saved`. Confirmation joins FIFO and must pass the checks again. |
| Bootstrap after installation | `queue` on merge, then an organization owner acting as a user | No speculative runs, automation or auto-apply. Publish the run link and end the GitHub job. The owner decides in Terroir. |

[WorkspaceDO admission](../../apps/control-plane/src/state/admission.ts) grants the first eligible writer only when locks, publication, recovery and the maintenance gate permit it. Dispatch checks the live grant, generation and head again inside the actor. Waiting and granted rows can expire. A dispatched writer requires explicit settlement. The first delivery must be less than 65 days old. Closed receipts stay as tombstones for at least 66 days.

## 2. One execution attempt per phase

The [runner port](../../packages/runner-port/src/index.ts) defines `PhaseSpec`, `PhaseCommand`, `SavedPlan` and `PhaseResult`. The same sequence runs once for plan and again for an approved apply. A Workflow completion means the dispatch step returned. Terraform can still be running.

```mermaid
sequenceDiagram
    participant R as RunDO
    participant W as WorkspaceDO
    participant F as RunWorkflow
    participant E as RunnerDO
    participant D as Runner daemon
    R->>W: Admit the phase receipt
    W-->>R: Granted
    R->>F: Create instance with the receipt ID
    F->>R: Execute run ID, phase and receipt ID
    R->>R: Check authorization and resolve pinned inputs
    R->>W: Dispatch with head, generation and token hash
    W-->>R: Live grant
    R->>E: Execute the pinned phase once
    E->>D: Start VM and check health
    E->>E: Persist dispatch
    E->>D: POST /execute
    D-->>E: 202 Accepted
    E-->>R: Accepted
    R-->>F: Dispatch complete
    loop Alarm until result or deadline
        R->>E: Inspect original receipt
        E->>D: GET /result/{receiptId}
        D-->>E: Pending or phase result
        E-->>R: Pending or durable result
    end
    R->>W: Transfer, release or record interruption
```

[RunWorkflow](../../apps/control-plane/src/runs/actor.ts) carries only `{ runId, phase, receiptId }`. Its single `step.do` has zero retries and a 125-minute timeout. Credentials, configuration bytes, output and phase results stay out of Workflow history. The receipt checks enforce single dispatch even if delivery repeats.

| Lost message or delay | Recovery |
| --- | --- |
| Admission reply | Re-read the same slot. A waiting run polls every five seconds. The actor arms a 30-second fallback alarm before work that may be interrupted. |
| Workflow create reply | Look up the instance by receipt ID. A terminal instance with no preparation claim and no explicit deferral fails the run. Allow up to two hours from the initial grant, including deferrals. |
| Deployment or lock changes before binding | An explicit `deferred` reply returns the slot to waiting. Keep `pending` or `confirmed` and retry admission from the alarm. Recheck all pins and authority under the same receipt. An invalid generation or changed apply head rejects the plan. |
| Interrupted preparation | Claim [preparation](10-state-machines.md#phase-dispatch) synchronously. Limit it to three minutes and enforce earlier deadlines. An expired claim cannot call the runner. Only an explicit deferral allows another preparation. |
| Dispatch or execute reply | RunDO records `sent` before RPC. [RunnerDO](../../apps/control-plane/src/runner.ts) claims `starting` before its first asynchronous operation and persists `dispatched` before the POST. A replay inspects the original attempt. A lost POST reply never permits another POST. |
| Result reply | Inspect again. RunnerDO stores the result before destroying the VM. RunDO polls every 750 ms for ten seconds, every three seconds until one minute, then every ten seconds. A missing result at deadline enters the stop path. |
| Release or audit reply | Repeat settlement against the same receipt. Preserve any verified stop and original interrupted head. Publish pending plan, decision and terminal events with stable identities. Resume unfinished retry work and automation notifications. |

If runner startup has no durable dispatch after three minutes from workspace binding or the earlier execution deadline, persist a startup failure before a delayed command can start. After the POST boundary, a stopped VM, a 410 response or a missing result on a lookup begun at least 60 seconds after a recorded POST attempt requests a stop. An earlier 404 can race the POST. Transport failures leave the outcome unknown. A stop request still requires termination evidence.

The [attempt reducer](../../packages/runner-port/src/attempt.ts) distinguishes a proven failure before dispatch, a dispatched attempt, and an irreversible stop. A cancel arriving first creates a tombstone. The [daemon](../../containers/tf-runner/src/main.ts) also deduplicates receipts in memory and accepts one production command per VM. The durable receipt prevents a second execution even if that process disappears.

## 3. What runs in the container

[Worker configuration](../../tools/bootstrap/deploy-config.ts) binds a container to RunnerDO. The actor named `runner:<phase>:<runId>` uses `ctx.container`, starts `standard-1` by default with internet access and polls `/health` on port 8080 for up to two minutes. It sets a ten-minute inactivity timeout and schedules a separate termination alarm. Plan and apply each start fresh.

### Binary and configuration

The [image](../../containers/tf-runner/Dockerfile) starts the daemon as root. The [sandbox](../../containers/tf-runner/src/sandbox.ts) runs Terraform and everything it starts as the `node` user, with no capabilities and no way to gain privileges. That user cannot read the Terraform binary, so the kernel also refuses to let providers trace Terraform. That user owns `/work/<runId>`. The daemon keeps the Terraform binary, the input file and its copy of the saved plan in `/work/<runId>-runner`, which `node` can read but not change. After each Terraform command the daemon stops every remaining process of `node` before it reads an output. The local development stack runs both as one user and has no such boundary.

The image exports only HashiCorp signing key `C874011F0AB405110D02105534365D9472D7468F` into the verification keyring. The [installer](../../containers/tf-runner/install.sh) accepts **Terraform 1.17.3 on Linux amd64**. Each phase downloads the ZIP, checksum manifest and detached signature over HTTPS. It runs `gpgv`, selects the exact archive name and checks SHA-256 before unpacking. The daemon requires an exact version match from `terraform version -json` and records the reported platform. A newer Terraform release needs an explicit change and qualification.

The [phase implementation](../../containers/tf-runner/src/phase.ts) verifies the archive digest and extracts into `/work/<runId>/config`. Both phases use the same absolute path to the configured working directory under that root. Configuration limits are 32 MiB compressed, 48 MiB expanded and 10,000 tar headers. The [shared parser](../../packages/runner-port/src/archive.ts) rejects traversal, links, special files and duplicate paths. It ignores client `.terraform` caches. A stale `errored.tfstate` or conflicting later override in the working directory fails preparation.

### State and credentials

The runner writes `zzzz_terroir_override.tf.json` to clear the cloud block and select the [HTTP backend](../../apps/control-plane/src/state/backend.ts). **Inside a remote run, `terraform.workspace` is `default`.** Pass the intended workspace name or environment as an explicit input if resource names or policy depend on it.

* The backend uses TLS and Basic auth via `TF_HTTP_USERNAME=run` and `TF_HTTP_PASSWORD` containing the phase credential. Under `/internal/tf-http-backend/v1/workspaces/<workspaceId>` a plan reads its pinned `GET /state` snapshot. An apply reads the current head, uses `POST /lock`, can write multiple `POST /state?ID=…` checkpoints and sends the lock ID in `DELETE /unlock`. The workspace checks receipt and lock generation. A repeated checkpoint must match the earlier bytes and publication record.
* The phase token is scoped to the run, workspace, receipt and expiry. The [executor relay](../../containers/tf-runner/src/relay.ts) additionally presents a daemon secret for artifacts, logs and preflight. The relay supplies no R2 credentials or encryption keys.
* The runner writes host-specific provider credentials to `~/.terraform.d/credentials.tfrc.json` in a disposable home for approved output reads. Bootstrap receives a separate [management credential](../../apps/control-plane/src/identity/credentials.ts) through that file and the sensitive, ephemeral `management_token` input. Plan has read access. Owner-approved apply has allowlisted writes. RunDO revokes this credential at phase end.
* Enabled [cloud credentials](../../containers/tf-runner/src/credentials.ts) use a loopback AWS container credential endpoint or GCP metadata endpoint. The gateway keeps the managed OIDC assertion out of the container. The runner receives exchanged credentials. Already issued credentials may remain valid until expiry.
* Terraform code and providers can read their inputs and reach the network. **Trusted merged bootstrap code can read secrets from state during planning.** Approval controls when Terroir starts apply. Protect the code allowed to plan.

### Commands and artifacts

| Stage | Command and checks |
| --- | --- |
| Initialize | `terraform init -no-color -input=false -lock=false`. Apply adds `-lockfile=readonly`. After init, preflight checks the live receipt, CI admission, applicable trigger or schedule approval and gateway revision. Before apply, [recheck the saved plan](../../apps/control-plane/src/runs/dispatch.ts), including the effective variable revision, and check for a concurrent stop or deadline. Enable bootstrap management only on success. |
| Plan | `terraform plan -input=false -no-color -lock=false -detailed-exitcode -out=<file>`. Validated options can add `-destroy`, `-refresh-only`, `-refresh=false`, `-minimal-refresh`, repeated `-target` or `-replace` and a private `-var-file`. Exit 0 means no changes, 2 means changes. Other exits fail. |
| Publish | `terraform show -json <file>` reads the daemon's copy of the plan and supplies change counts, imports, replacements and a separate drift summary. Keep the total drift count and at most 100 address, type and action entries within 128 KiB. Upload binary plan, JSON and any nonempty provider lock as separate encrypted artifacts, each capped at 32 MiB. Verify upload digests. The control plane derives object names from the receipt and ignores names in the result. |
| Apply | Verify the saved platform and image identity, configuration and plan digests, and provider lock. Run `terraform apply -input=false -no-color <file>` against that exact plan. No replan. No approval prompt in the VM. |

A configuration using only built-in providers may have no `.terraform.lock.hcl`. Missing and zero-byte locks use `lockKey: null` and SHA-256 of the empty byte string. No empty object is uploaded. A named lock must download and verify. Apply checks the resulting lock digest again after init. A missing named artifact or changed pin fails the phase. The [state upload limit](../../apps/control-plane/src/platform.ts) defaults to 95 MiB and is independent of the smaller configuration and plan limits.

## 4. Approval and completion

The [run reducer](../../packages/domain/src/run.ts) finishes plan-only runs and ordinary no-op plans as `planned_and_finished`. A saved plan or `allow-empty-apply` can still require apply with zero changes. Authorized auto-apply enters `confirmed` directly when an apply is needed. An ordinary manual plan enters `planned`. A pending decision needs no container, Workflow wait or open client connection.

* Approval and discard require `apply`, or a user with owner authority for bootstrap. Authorized users can approve their own runs. `REQUIRE_APPROVAL_COMMENT=true` makes a comment mandatory. The decision window is `APPROVAL_TIMEOUT_DAYS`, default 7, range 1–30. An alarm checks the deadline at least hourly. Expiry discards the plan.
* CI actions must match the originating subject and have the required scope. A renewed credential can represent the same job. [Live admission](../../apps/control-plane/src/runs/model.ts) can survive job token expiry for human handoff. A disabled, deleted or replaced trust rule, changed scope or project move can invalidate it. The action guard rejects a different CI subject with 403. An authorized human can still discard a stale plan.
* [Pin checks](../../apps/control-plane/src/runs/dispatch.ts) run at confirmation and again at dispatch. Check remote mode, bootstrap policy, Terraform version, working directory, applicable destroy policy, authorization, recovery generation, state ID, serial, lineage, effective variables, cloud grant revision and saved plan. Automation also checks the committed configuration. A stale confirmation returns 409. A later mismatch fails dispatch.
* After successful apply, record the committed configuration and whether this receipt advanced the head before releasing the writer. Persist `applied` and publish the audit and automation events. A replay uses the recorded decision so an old completion cannot overwrite a newer writer's baseline.

## 5. Cancellation and interrupted applies

1. **Record the stop.** Cancel requires `plan` for plan-only runs and `queue` otherwise. A persisted stop prevents a late success from winning. After 30 seconds of graceful cancellation, an admin may force-cancel a run still planning or applying. This is separate from automatic deadline handling.
2. **Close both receipts.** Close plan and apply slots to cover a racing transfer. Revoke executor authority and bootstrap management access before signaling the runner. During graceful shutdown only the original daemon proof can stage a recovery copy. Its window cannot grow on replay. A forced stop removes it.
3. **Verify termination.** The daemon sends one SIGINT to the process group and allows 45 seconds before SIGKILL. Repeated cancel requests join the same wait. Each graceful cancel RPC waits at most five seconds so the controller can check for escalation. Force immediately terminates the local process group and cancels any recovery upload. A forced container stop destroys the VM. A failed call or timeout leaves termination unverified. Plan has a 60-minute deadline and apply defaults to 120 minutes (`MAX_APPLY_MINUTES`, 1–1,440). The daemon ends recovery uploads 55 seconds after its local deadline to leave time for cleanup. RunDO can force termination one minute past its own deadline. The phase credential and runner alarm have a five-minute outer margin.
4. **Settle or fence.** Keep an unverified plan in closing. For a sent apply with no result, or a failed apply that started Terraform, record an interruption and increment the recovery generation even if no checkpoint arrived. The run can be terminal while new writes remain blocked. Preserve the last confirmed head, stop evidence and any staged state. The [CLI projection](../../apps/control-plane/src/runs/presentation.ts) maps `force_canceled` to `canceled` for Terraform's exit handling and retains `cancellation-kind`.

On a non-forced apply failure the runner attempts to stage a bounded, regular `errored.tfstate` without following symlinks. A hard kill can leave no bytes. Staging never promotes a state version. After verifying the stop, a workspace admin or organization owner can adopt a usable checkpoint, explicitly reconcile or authorize one retry after acknowledging possible untracked resources. Bootstrap requires an organization owner. The [retry action](../../apps/control-plane/src/runs.ts) requires acknowledgment, reason and expected head. It references the interrupted receipt and creates a fresh plan with auto-apply disabled. Unlocking alone cannot clear the incident.

## 6. Schedules, drift and triggers

The [Worker scheduled handler](../../apps/control-plane/src/index.ts) calls [automation](../../apps/control-plane/src/automation.ts) every minute outside maintenance. `RunWorkflow` is the only Workflow binding. Drift checks, scheduled runs and upstream triggers all use committed configuration and the ordinary run path. They require no repository checkout. Automatic approval of a scheduled or triggered run also needs a complete baseline. An apply with targets, run variables, refresh-only or destroy mode records its configuration as incomplete, and later unattended plans wait for approval until an ordinary apply of the whole configuration succeeds. Bootstrap cannot be a destination.

* **Clocks.** [Schedule transitions](../../apps/control-plane/src/automation/lifecycle.ts) use separate five-field UTC cron expressions. Scan up to 200 workspaces per tick. Skip busy workspaces before claiming a new slot. Resume pending work first, then claim the earliest due slot by revision. Scheduled runs win ties. Only the winning cursor advances. A deterministic run ID lets a later tick recover a lost dispatch reply or observe completion that raced the pending-run write.
* **Drift.** A refresh-only, plan-only run records drift. Terroir never applies that plan. A manual check needs `plan`. Schedule changes need `settings` and enabling scheduled auto-apply also needs `apply`. Failed checks retain unresolved drift evidence and record the last attempt separately. After five consecutive automatic errors on the current policy, pause both schedules. A manual check can update drift evidence but cannot consume or reset the failure budget. Discard, approval expiry and cancellation release the slot without a health verdict. Before the first apply, skip automatic slots without counting a failure. A manual check returns 422 until there is a baseline. Saving an unchanged policy preserves the streak. Resuming or changing an active policy resets it. A pending scheduled auto-apply blocks a policy change, an assessment toggle or workspace deletion with 409. If deletion reserves first, a stale tick cannot claim that workspace. Pausing future runs leaves a manual plan and its lease intact.
* **Triggers.** Creating an edge requires source read and destination settings access. A recursive reachability check and insert reject cycles. A successful apply that advanced state queues one delivery per eligible edge and upstream run. Process up to 20 per tick. Claims last two minutes. Failures delay five minutes. After five failures an explicit retry needs destination `settings` and `queue` and the current delivery ID. Reuse the original run key. Only the original claim can carry automatic approval for the pinned destination revision. A new run created on retry requires manual approval. A changed destination also invalidates automatic approval before apply.
* **Repair.** Each tick rotates through one workspace to sweep configuration publication and rearm missing alarms for up to 20 recent run references. Normal progress relies on durable alarms.

## 7. One byte stream per phase

The [relay](../../containers/tf-runner/src/relay.ts) serializes stdout and stderr as UTF-8 chunks up to 64 KiB. It removes framing bytes and masks known credentials across chunk boundaries. Do not rely on masking to contain intentional disclosure.

**Protected logs** use [Terraform machine events](../../containers/tf-runner/src/protected-log.ts) instead of the provider’s text. The runner emits progress for known operations, unindexed root resource labels, error text with known secrets masked, and verified counts. It withholds warnings, values, instance keys, IDs, progress of provisioners, stderr and other initialization text. This applies to bootstrap, inputs marked sensitive and CLI overrides. A custom Terraform expression can still write a secret to an output. Authorized state readers can see raw outputs and plans.

Errors are the exception, because a run that fails without a reason cannot be fixed. The runner holds them until Terraform stops, then [masks](../../containers/tf-runner/src/mask.ts) the run credentials, sensitive variables, secrets that [earlier applies received](../../apps/control-plane/src/runs/secrets.ts), and every value that Terraform marks as sensitive in the state or the plan. It also matches common encodings and any shared piece of eight characters. Everyone who may view the run sees the result. If the runner cannot read those secrets, or the run opens an ephemeral resource, it shows only the file and line of each error.

Masking is a safeguard, not a boundary. It misses values shorter than four characters, secrets that nobody marked, secrets transformed in other ways, and former secrets that were replaced before Terroir began to record them, were applied through local execution, or no longer fit in the 1 MiB record of a workspace.

A workspace remembers protected mode once it dispatches an apply with sensitive inputs or commits state with marked attributes or sensitive outputs. A state head without recorded provenance also receives protection. A later plan or destroy can print a previous value through a different, unmarked field. Removing the variable, changing its mark or rolling back cannot safely undo that history. A speculative run with a sensitive input uses protection for that run without changing the workspace.

[RunDO log storage](../../apps/control-plane/src/runs/log.ts) writes an immutable encrypted object per sequence under `logs/<run>/<phase>/<seq>`. SQLite indexes phase, sequence, start, size and key. Acknowledged duplicates are harmless. Gaps fail. The relay retries a lost reply with the same sequence. If delivery fails repeatedly, it continues draining both pipes and marks `logs-incomplete` so the apply can finish.

Both transports count **bytes**, including STX (`0x02`) at offset zero, payload from offset one and ETX (`0x03`) only when the phase finishes. A read can end inside a UTF-8 character. Each read visits at most 16 objects. Continue until ETX, including after short or empty live polls.

| Reader | Contract |
| --- | --- |
| CLI | The phase supplies a [signed](../../apps/control-plane/src/signed.ts) `log-read-url` valid for three hours. For unfinished applies over two hours, the URL lifetime is the configured timeout plus an hour, up to 25 hours. Fetch the phase again to renew access. `GET /signed/:sig/logs/:id/:phase` accepts `offset` and `limit`, default 64 KiB and maximum 1 MiB including markers. Each read requires current `runs:read`. The handler rechecks access after reading each nonempty batch. The signed path lets go-tfe replace the query on each poll. Expired logs return 410. |
| Browser | The [log socket](../../apps/control-plane/src/runs/log-socket.ts) requires an Access session and `runs:read`. Connect to `/ws/runs/:id/:phase?offset=<byte>`. Up to 32 sockets per run. Each socket gets one binary frame of at most 64 KiB at a time. Acknowledge the next byte offset in decimal. Invalid acknowledgments close with 1008. The actor rechecks access before delivery and on heartbeat. A ping also repairs missed notifications. Access loss closes with 4003. The [viewer](../../apps/web/src/runs.tsx) keeps its [decoder and cursor](../../apps/web/src/log-stream.ts) across reconnect and HTTP fallback. |
| Plan JSON | `GET /api/v2/plans/:id/json-output` and its `json-output-redacted` counterpart redirect with 307 to a signed download. The first requires `state:read` and the second `plans:read`. Both record an audit event. CI cannot download raw plans or logs. |

## 8. Operations and verification

* **Diagnostics.** Inspect run status, timestamps, stop decision, recovery and phase `logs-incomplete`. The daemon reports the failed stage in the phase log when delivery succeeds. `timing-ms` reports available startup, binary verification, init and execution durations. Plan execution includes publication. Those durations omit queue and approval time. A failure before `terraform plan` or `terraform apply` starts has `started: false` in the runner result. A missing result is ambiguous. Avoid copying signed URLs, raw logs, plan JSON or state into issue reports.
* **Retention.** `RUN_RETENTION_DAYS` defaults to 30 days from a terminal decision. Mark the run expired before deleting log objects in batches of up to 500 and removing the plan receipt's artifacts, including partial uploads. Keep active and recovery evidence, including interrupted runs with a retry link. This cleanup leaves state and audit history intact.
* **Deployments.** Use the [drain procedure](../../apps/control-plane/MAINTENANCE.md) before changing Worker or runner code. Wait for a complete, clean scan under one maintenance revision. Existing writers can checkpoint and stop. An unverified stop blocks deployment.
* **Verification.** Focused models cover [run decisions](../../packages/domain/src/run.test.ts), [queue and recovery](../../tests/admission/queue.test.ts), [attempts](../../packages/runner-port/attempt.test.ts), [automation](../../apps/control-plane/src/automation/lifecycle.test.ts) and [log framing](../../tests/log-stream.test.ts). The [stock CLI check](../../tests/cli/check.ts) exercises remote behavior locally. The loopback daemon uses `LOCAL_TERRAFORM_PATH`. It cannot establish production image startup, signature verification, live identity exchange or deployed recovery behavior. Those need [hosted checks](../../.agents/skills/verify/references/hosted-checks.md). The [performance scenario](../testing.md#performance-scenario) covers parallel plans and long logs.

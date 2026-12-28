---
title: Recover an interrupted apply
description: Check what changed after an interrupted Terraform apply, choose a safe checkpoint and review a fresh plan before resuming writes.
---

Open **Runs** in the workspace and select the original run. Read the status beside the run title. If you see **Uncertain apply**, pause other writers, including scheduled runs, upstream triggers and GitHub workflows. Keep them paused until you verify the result.

## Find your run status

| Run status | What to do |
| --- | --- |
| **pending** | Wait for the run to start. Check earlier runs and workspace locks if the queue stalls. |
| **planning** | Wait for the plan or choose **Cancel run** to stop it. |
| **planned** | [Review the plan](/runs/approvals/). Choose **Confirm & apply** or **Discard**. |
| **planned and saved** | Review the saved plan. Terroir checks that it is still current when you confirm. |
| **planned and finished** | There is nothing to approve. No apply started. |
| **confirmed** | Follow this run. Approval is already recorded. |
| **applying** | Wait for completion. If you must stop, choose **Cancel run** so Terraform can save changes. |
| **applied** | Check the current state and outputs. |
| **discarded** | The plan is closed. No apply started. |
| **canceled** | Check the last phase. If the apply started, inspect state and the recovery panel below. |
| **force canceled** | Check that the writer stopped. Compare actual resources with the last saved state. |
| **errored** | Read the failing phase’s log. If the apply started, check for **Uncertain apply** before starting another run. |

After 30 seconds an admin can use **Force cancel** on a run still planning or applying. This can lose the last changes. **Force unlock** only clears a manual lock. It cannot resolve an uncertain apply.

## Check the recovery panel

| What the run shows | Next step |
| --- | --- |
| **Uncertain apply** | Writes are blocked. Inspect this attempt before choosing a recovery action. |
| **Open retry** | Follow the existing retry. Do not submit another one. |
| **Apply reconciled** | The queue is open. [Verify the result](#verify-before-resuming) before resuming other writers. |

If the service is unavailable, keep writers stopped and use [offline recovery](/operations/backup/). During an upgrade, use the [owner API](/operations/upgrade/#owner-api-during-an-upgrade).

A workspace admin or organization owner can resolve an ordinary incident. Only an organization owner can resolve one in `platform-bootstrap`. State inspection requires state read access. Adoption and reconciliation also require state write access.

## Check the attempt against real resources

1. On **Uncertain apply**, record **Attempt** (the receipt ID), **Checkpoint** (the reviewed state version ID or **None**) and **Last credential expiry** if shown. Check for provider operations still in progress and credentials that outlive the runner.
2. Choose **Inspect state**. Under **State versions**, select the **Current** serial. Compare **Version**, **Lineage** and **SHA-256** with your records. If **Publication pending** appears, allow publication to finish. Investigate a persistent delay before choosing a checkpoint.
3. Check **Staged state** for refused writes. Match the receipt to **Attempt** and compare the recorded resources with inventory. For example, if a database exists but its address is absent from current state, look for its exact provider ID in the staged file. Protect every **Download** as plaintext containing secrets.

## Choose one recovery action

| Situation | Action | Result |
| --- | --- | --- |
| A staged checkpoint matches this attempt and the actual resources | **Adopt** in **Staged state** | Publishes a new version and unblocks the queue. |
| Current state is usable, or you have isolated the workspace for manual repair | **Reconcile without retry** on the run | Immediately reopens the queue with saved state unchanged. |
| You accept the remaining uncertainty and want another plan from this configuration | **Retry with fresh plan** on the run | Creates a new run with auto-apply disabled. Destroy mode, targets, replacements and run variables carry over. |

Adoption requires a verified stop and a nonempty lineage matching any existing head. **Unverified backup** files and checkpoints with oversized outputs cannot be adopted. Preserve useful evidence privately for manual repair. [Restoring an older version](/operations/backup/) is a separate operation for an idle workspace.

Check the displayed checkpoint, enter a reason and type the workspace name. Retry and reconciliation also require acknowledging the risk of duplicate resources, missing state and outstanding credentials. If the executor may still be running, those actions attempt to stop it. They fail if Terroir cannot verify the stop.

## Verify before resuming

- On a conflict or lost reply, reload the original run. Check for **Apply reconciled** or **Open retry** and read the latest checkpoint before acting again.
- After adoption, verify the new **Current** version. Have an organization admin or owner confirm its `state.committed` event in **Audit log**. Resolve any resources missing from state.
- Review the retry plan or run `terraform plan` from the initialized ordinary workspace. **Discard** any plan that would duplicate, replace or destroy resources unexpectedly. Use **Confirm & apply** only for reviewed changes.
- For `platform-bootstrap`, [review any retry](/runs/approvals/#make-one-decision) as the organization owner. Once it finishes or you discard it, [verify the existing workspace](#verify-an-existing-bootstrap-workspace).

Resume other writers after a fresh plan shows no unexpected changes. Keep a record of the run IDs, checkpoint, inventory checks and decision.

### Why check the provider inventory?

A provider can create a resource before Terraform saves it. A checkpoint can also survive a lost reply. Even when **Checkpoint** shows **None**, compare the provider’s activity log and inventory with state.

## Verify an existing bootstrap workspace

Use the matching release and reviewed platform directory from the protected repository. Pause other writers and confirm that no upgrade is active. For older installations with a `.private` sibling, follow [legacy owner verification](/operations/legacy-owner/).

### Check the remote run

1. Check `terroir.json` and `backend.tf` against the intended organization, host and `platform-bootstrap`. Compare the current version and state digest with the [independent recovery record](/operations/backup/#save-the-recovery-evidence).
2. Sign in as the owner when prompted. Submit a normal remote run with the unchanged configuration. The bootstrap workspace rejects speculative plans.

```sh
npx @@CLI@@ status ./plans/terroir
npx @@CLI@@ apply ./plans/terroir
```

3. Open the linked run under **platform-bootstrap → Runs**. Expect **planned and finished**, no approval request and an unchanged state version. On a lost reply, check that same run instead of submitting another. [Discard](/runs/approvals/#make-one-decision) any unexpected plan and resolve the difference before allowing writes.

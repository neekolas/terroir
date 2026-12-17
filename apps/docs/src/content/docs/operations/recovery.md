---
title: Recover an interrupted apply
description: Check what changed after an interrupted Terraform apply, choose a safe checkpoint and review a fresh plan before resuming writes.
---

During an upgrade, use the [owner API](/operations/upgrade/#owner-api-during-an-upgrade) while the UI is paused.

Open **Runs** in the workspace and select the original run at `/workspaces/<workspace-id>/runs/<run-id>`. Pause other writers, including scheduled runs, upstream triggers and GitHub workflows. Keep them paused until you verify the result.

:::caution[A missing checkpoint proves very little]
A provider can create a resource before Terraform saves anything. A saved checkpoint can also survive a lost reply. Check the provider’s inventory and activity log even when the state looks unchanged.
:::

## Identify what is blocking the workspace

| What you see | What to do |
| --- | --- |
| GitHub finished and the run awaits approval | Continue with [approval or discard](/runs/approvals/). The job can end while the run waits. |
| Terraform is still running and needs to stop | Choose **Cancel run** to request a final checkpoint. After 30 seconds an admin can **Force cancel** a run still planning or applying. This can lose the last changes. |
| A manual workspace lock | Check the holder, reason and lock ID. Ask the holder to **Unlock**. An admin can **Force unlock** a stale lock after verifying the writer has stopped. |
| **Uncertain apply** | Terroir blocks further writes. Unlocking cannot resolve this incident. Follow the steps below. |
| The service is unavailable | Keep writers stopped independently and use [offline recovery](/operations/backup/). |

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

## Verify an existing bootstrap workspace

Use this check after recovery, an upgrade or an approved platform change. It works after state advances past serial 1. Keep other writers paused independently. The installer’s `cutover` and `verify` commands are for the first migration only.

Use the [installation tools](/start/install/) with the original root and hostname. Match the CLI version to the installation. Keep shell tracing off.

```sh
umask 077
platform="$HOME/platform-infra"
host="tf.example.org"
npx @terroir-infra/cli@0.0.1 status "$platform"
```

Confirm a managed installation. With owner credentials, check that the live service is online and no upgrade is active before running the check. If you lost the backend metadata, sign in below, [restore the operator root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#deploy-a-release-or-gateway-change) and repeat `status`. Stop on any migration prompt.

### Sign in as the owner

Check that `$host` matches the installation. Confirm you own `$platform.private` and its `.terraform.d` directory (both mode `0700`). If `.terraform.d` is missing, create it with that mode. Keep `credentials.tfrc.json` at `0600`.

Sign in again even if the isolated home still contains a revoked token.

```sh
env -i PATH="$PATH" HOME="$platform.private" CHECKPOINT_DISABLE=1 \
  terraform login "$host"
```

On **Connect Terraform CLI?**, check the organization, email and `owner` role. Note the public label, such as `Terraform CLI · 12AB-34CD-56EF`, before choosing **Authorize CLI**. Confirm login succeeded.

If you are starting an upgrade, return to the [upgrade preflight](/operations/upgrade/#preflight) now.

### Check the remote run

1. Wait until maintenance is off. Check that `backend.tf` points to the original host, organization and `platform-bootstrap`. Match the workspace ID and cloud lineage to `$platform.private/migration.json`. Check the **Current** version and digest against your [latest published record](/operations/backup/#save-the-recovery-evidence).
2. Use the reviewed platform revision that matches the installation. Include the inline modules, `installation.auto.tfvars`, cloud backend, provider lock and `.terraformignore` in the upload. Exclude state, plans, backups, credentials and logs. Plan code can use the [Cloudflare write token](/reference/trust/#why-bootstrap-needs-stricter-controls) before approval.
3. Start a normal remote run. This workspace rejects speculative `terraform plan` requests. Never pass `-auto-approve`, a saved plan or `TF_VAR_management_token`. **If Terraform asks for approval, answer `no`.**

```sh
env -i PATH="$PATH" HOME="$platform.private" CHECKPOINT_DISABLE=1 \
  terraform -chdir="$platform" apply
```

Require `No changes.` and no approval prompt. Open the matching run ID under **platform-bootstrap → Runs**. Confirm **planned and finished** and an unchanged state version.

On any change, error or lost reply, keep other writers paused and inspect that same run. [Discard](/runs/approvals/#make-one-decision) any pending verification plan. Never confirm a change during this check.

### Revoke the isolated login

When finished, including after a failed check, open **API tokens → Personal**. Find the exact label you noted at consent. If the label appears twice, match the `at-` ID under the description to **Target** on the corresponding `auth.cli_login` event in **Audit log**. Stop if you cannot identify the login.

Choose **Revoke** on that row and check the label and ID in the confirmation. The installer’s `revoke` command only ends setup access. `terraform logout` only removes a local copy.

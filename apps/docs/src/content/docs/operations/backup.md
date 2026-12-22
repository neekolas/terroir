---
title: Back up and restore state
description: Keep the evidence needed to prove the latest Terraform state, restore an earlier version or recover an encrypted checkpoint during an outage.
---

| Goal | Procedure |
| --- | --- |
| Keep a verifiable copy of the current state | [Save the recovery evidence](#save-the-recovery-evidence) while Terroir is available. |
| Undo an incorrect state change in an idle workspace | [Restore an earlier version](#restore-an-earlier-version). |
| Recover a refused write after an interrupted apply | [Check the attempt and adopt a staged checkpoint](/operations/recovery/). |
| Read the last committed state while Terroir is down | [Recover offline from R2](#recover-offline-from-r2). |

:::note[Release candidate]
Encrypted publication and offline recovery have run on Cloudflare with synthetic state. Vault-backed recovery, hosted operator sign-in and the first approved platform update still need verification on the release build. Keep production state on its existing backend until the [release checks](/reference/compatibility/) pass.
:::

## Save the recovery evidence

Keep the reviewed platform root and a separate record of the public recovery key fingerprint. Verify that the original seed is available to recovery administrators in your [independent vault or protected file](/reference/setup/#choose-a-recovery-vault). Keep vault access separate from bucket credentials. The default Cloudflare-only setup has no independent copy and cannot use offline recovery. For [legacy installations](/operations/legacy/), preserve the original seed, private receipts and pre-migration backup until migration and recovery checks pass.

After each commit, keep an independent record of the latest published version.

1. With state read access, open **State** at `/workspaces/<workspace-id>/state`. Under **State versions**, select the **Current** serial. Wait for **Publication pending** to clear.
2. Record the workspace ID, **Version**, **Lineage**, serial and lowercase **SHA-256** of the state bytes. Have an organization owner or admin open **Audit log** at `/audit`. Find `state.committed` with the version as **Target** and choose **Inspect** to check the digest. Keep receipts and audit history outside the service.
3. For a local copy, choose **Download** on that version. Use an encrypted, private destination outside Git and synced folders. Compare the digest with your independent record before relying on the file.

```sh
shasum -a 256 "$PRIVATE_DIR/$PROVEN_VERSION_ID.tfstate"
```

Keep the encrypted objects, key envelopes, receipts, commit markers and refusal or abort records together under their original keys. Exclude state and audit history from expiration rules. Logs and plans from closed runs expire after 30 days by default unless still needed for recovery.

:::caution[State contains plaintext secrets]
A downloaded file can expose sensitive outputs and provider credentials. Legacy bootstrap state includes a Cloudflare write token. Keep the seed separate from bucket access. Review output sharing before restoring state. Approved consumers can read sensitive values, and revoking access cannot recall prior copies.
:::

## Restore an earlier version

Use a workspace admin or organization owner with state read and write access. Only an owner can restore `platform-bootstrap`. Pause all writers and downstream consumers. Verify that no active run, manual lock, pending publication or unresolved incident remains.

On **State**, record the current version ID. Select the earlier serial and use **Compare with** to check it against the current version. The comparison shows changed addresses. Verify the underlying resource IDs against live inventory. Choose **Restore**, check **Current checkpoint**, enter a reason and type the workspace name.

Terroir checks the expected head under an exclusive lock and requires matching lineage. If the head changed, reload and repeat the comparison. Restore and adoption both preserve the source and publish a new serial one above the larger of the source serial and the highest committed serial. Restoring `#16` after a high of `#18` creates `#19`. Real infrastructure stays unchanged.

## Recover offline from R2

1. Block new dispatch outside Terroir. Stop runners, revoke outstanding credentials or wait for expiration and verify no writer remains. Keep this fence through repair. `--writers-fenced` records your assertion. The CLI cannot enforce it.
2. Prove the latest committed version and SHA-256 from independent receipts and audit records. Resolve any interrupted apply or publication delay first. A bucket listing cannot show whether the newest objects are missing.
3. Use a verified release, a reviewed platform project and a trusted recovery host. Confirm that the installation fingerprint matches your independent record. Authorize your recovery vault. For file recovery, add `--recovery-file /protected/acme.key` to the command below. Use the original private file or a verified copy owned by you, with mode `0600` or `0400`. Provide read-only list and object access to the state bucket via `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and optional `R2_SESSION_TOKEN`.
4. Supply an absolute path to a trusted executable outside the project. The helper consumes verified plaintext state from standard input and must return zero only after saving it to a private recovery destination. It receives `PATH`, `HOME` and `TERROIR_DESTINATION_*` variables and has two minutes to finish. Keep credentials and state out of logs and command arguments.

```sh
npx @terroir-infra/cli@0.0.1 pull-state --installation ./platform \
  --workspace-id "$WORKSPACE_ID" --version-id "$PROVEN_VERSION_ID" \
  --sha256 "$PROVEN_SHA256" --writers-fenced \
  --destination-helper /absolute/path/to/save-recovered-state
```

If evidence conflicts or is missing, keep writers fenced and reconcile the pending upload or publication. Never delete an orphan or invent a marker. On delivery failure, check the destination before trying again.

For the legacy file-based reader, see the [protected file procedure](https://github.com/neekolas/terroir/blob/main/apps/cli/README.md#protected-file-recovery). It writes plaintext locally. Use only a dedicated recovery host when you explicitly need that copy.

## Rehearse with synthetic state

Use a disposable workspace with two committed snapshots from a `terraform_data` fixture. The offline command must reject the older version and digest. With the proven latest pair, compare the result against the original bytes. Copy that file as `terraform.tfstate` into a fresh private directory with only the matching fixture and a local backend. Run Terraform 1.17.3 there.

```sh
terraform init
terraform plan -refresh=false -detailed-exitcode
```

Expect exit code `0`. This checks the fixture against the saved state. It skips refresh and cannot establish the condition of live resources.

## Verify the repair

Preserve the verified copy. Repair a separate copy in a fresh local backend with the matching configuration. Reconcile actual resources and compare lineage, serial and current version again under lock. Use a normal locked import or state push only after resolving differences. With remote execution this needs an organization admin. Never overwrite immutable source objects.

For either recovery path, confirm the published head and audit record. Require a zero-change plan before reopening writes. For `platform-bootstrap`, [sign in as the owner and verify the existing workspace](/operations/recovery/#verify-an-existing-bootstrap-workspace). Revoke emergency credentials and record the actor, reason and verified version without including state or secrets.

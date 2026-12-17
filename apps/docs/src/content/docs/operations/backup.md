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
Encrypted publication and offline recovery have run on Cloudflare with synthetic state. Hosted operator sign-in, managed migration and the first approved platform update still need verification on the release build. Keep production state on its existing backend until the [release checks](/reference/compatibility/) pass.
:::

## Save the recovery evidence

During [installation](/start/install/), escrow the original `$platform.private/pq-seed` in an independent offline vault. Record the printed **public key** SHA-256 separately. Retain the reviewed Terraform root and encrypted copies of the private receipts (`seeded`, `backend.tf`, `org.sha256` and `migration.json`). Keep the pre-migration backup until you verify [cutover](/start/migrate/) and rehearse recovery.

After each commit, keep an independent record of the latest published version.

1. With state read access, open **State** at `/workspaces/<workspace-id>/state`. Under **State versions**, select the **Current** serial. Wait for **Publication pending** to clear.
2. Record the workspace ID, **Version**, **Lineage**, serial and lowercase **SHA-256** of the state bytes. Have an organization owner or admin open **Audit log** at `/audit`. Find `state.committed` with the version as **Target** and choose **Inspect** to check the digest. Keep receipts and audit history outside the service. `migration.json` only proves the first migration.
3. For a local copy, choose **Download** on that version. Use an encrypted, private destination outside Git and synced folders. Compare the digest with your independent record before relying on the file.

```sh
shasum -a 256 "$PRIVATE_DIR/$PROVEN_VERSION_ID.tfstate"
```

Keep the encrypted objects, key envelopes, receipts, commit markers and refusal or abort records together under their original keys. Exclude state and audit history from expiration rules. Logs and plans from closed runs expire after 30 days by default unless still needed for recovery.

:::caution[State contains plaintext secrets]
A downloaded file can expose sensitive outputs and provider credentials. Bootstrap state includes a Cloudflare write token. Keep the seed separate from bucket access. Review output sharing before restoring state. Approved consumers can read sensitive values, and revoking access cannot recall prior copies.
:::

## Restore an earlier version

Use a workspace admin or organization owner with state read and write access. Only an owner can restore `platform-bootstrap`. Pause all writers and downstream consumers. Verify that no active run, manual lock, pending publication or unresolved incident remains.

On **State**, record the current version ID. Select the earlier serial and use **Compare with** to check it against the current version. The comparison shows changed addresses. Verify the underlying resource IDs against live inventory. Choose **Restore**, check **Current checkpoint**, enter a reason and type the workspace name.

Terroir checks the expected head under an exclusive lock and requires matching lineage. If the head changed, reload and repeat the comparison. Restore and adoption both preserve the source and publish a new serial one above the larger of the source serial and the highest committed serial. Restoring `#16` after a high of `#18` creates `#19`. Real infrastructure stays unchanged.

## Recover offline from R2

1. Block new dispatch outside Terroir. Stop runners, revoke outstanding credentials or wait for expiration and verify no writer remains. Keep this fence through repair. `--writers-fenced` records your assertion. The CLI cannot enforce it.
2. Prove the latest committed version and SHA-256 from independent receipts and audit records. Resolve any interrupted apply or publication delay first. A bucket listing cannot show whether the newest objects are missing.
3. On a trusted host, place the original 32-byte seed in standard Base64 in `$PRIVATE_DIR/pq-seed`, a private regular file with mode `0400` or `0600` on encrypted storage. Keep shell tracing off.

From the reviewed checkout with frozen dependencies installed, compute the public key fingerprint. Stop unless it matches your installation record.

```sh
node --input-type=module - "$PRIVATE_DIR/pq-seed" <<'JS'
import { readFileSync } from 'node:fs'
import { publicKeyForSeed, sha256Hex } from './packages/crypto/src/index.ts'
const seed = readFileSync(process.argv[2], 'utf8').trimEnd()
console.log(sha256Hex(publicKeyForSeed(seed)))
JS
```

Supply bucket-scoped read-only list and object access via `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and, for temporary credentials, `R2_SESSION_TOKEN`. Use the independent **state** digest and a new destination.

```sh
node apps/cli/src/recovery.ts pull-state \
  --account-id "$ACCOUNT_ID" --bucket "$STATE_BUCKET_NAME" \
  --workspace-id "$WORKSPACE_ID" --version-id "$PROVEN_VERSION_ID" \
  --sha256 "$PROVEN_SHA256" --pq-seed-file "$PRIVATE_DIR/pq-seed" \
  --out "$PRIVATE_DIR/terraform.tfstate" --writers-fenced
```

The [recovery CLI](https://github.com/neekolas/terroir/blob/main/apps/cli/README.md) verifies the commit chain, receipts, key envelope, exact bytes, lineage and serial before creating a `0600` file. For larger states, set `--max-body-bytes` to the verified installation limit in bytes. The default is 95 MiB.

If evidence conflicts or is missing, keep writers fenced and reconcile the pending upload or publication. Never delete an orphan, invent a marker or use a leftover temporary file. An existing destination remains untouched.

## Rehearse with synthetic state

Use a disposable workspace with two committed snapshots from a `terraform_data` fixture. The offline command must reject the older version and digest. With the proven latest pair, compare the result against the original bytes. Copy that file as `terraform.tfstate` into a fresh private directory with only the matching fixture and a local backend. Run Terraform 1.17.3 there.

```sh
terraform init
terraform plan -refresh=false -detailed-exitcode
```

Expect exit code `0`. This checks the fixture against the saved state. It skips refresh and cannot establish the condition of live resources.

## Verify the repair

Preserve the verified copy. Repair a separate copy in a fresh local backend with the matching configuration. Reconcile actual resources and compare lineage, serial and current version again under lock. Use a normal locked import or state push only after resolving differences. Never overwrite immutable source objects.

For either recovery path, confirm the published head and audit record. Require a zero-change plan before reopening writes. For `platform-bootstrap`, [sign in as the owner and verify the existing workspace](/operations/recovery/#verify-an-existing-bootstrap-workspace). Revoke emergency credentials and record the actor, reason and verified version without including state or secrets.

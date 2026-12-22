---
title: Legacy owner login
description: Verify a workspace created with the former local-state installer.
pagefind: false
---

Only use this with the original [legacy installation](/operations/legacy/). Set `legacy_cli` to the absolute path of its matching CLI.

Use this check after recovery, an upgrade or an approved platform change. It works after state advances past serial 1. Keep other writers paused independently. The installer’s `cutover` and `verify` commands are for the first migration only.

Use the [installation tools](/operations/legacy/) with the original root and hostname. Match the CLI version to the installation. Keep shell tracing off.

```sh
umask 077
platform="$HOME/platform-infra"
host="tf.example.org"
"$legacy_cli" status "$platform"
```

Confirm a managed installation. With owner credentials, check that the live service is online and no upgrade is active before running the check. If you lost the backend metadata, sign in below, [restore the operator root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#deploy-a-release-or-gateway-change) and repeat `status`. Stop on any migration prompt.

### Sign in as the owner

Check that `$host` matches the installation. Confirm you own `$platform.private` and its `.terraform.d` directory (both mode `0700`). If `.terraform.d` is missing, create it with that mode. Keep `credentials.tfrc.json` at `0600`.

Sign in again even if the isolated home still contains a revoked token.

```sh
env -i PATH="$PATH" HOME="$platform.private" CHECKPOINT_DISABLE=1 \
  terraform login "$host"
```

On **Connect Terraform CLI?**, check the host, organization, email and `owner` role. Note the public label, such as `Terraform CLI · 12AB-34CD-56EF`, before choosing **Authorize CLI**. Confirm login succeeded.

If you are starting an upgrade, return to the [upgrade preflight](/operations/legacy-upgrade/#preflight) now.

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

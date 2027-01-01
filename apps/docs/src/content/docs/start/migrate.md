---
title: Legacy bootstrap migration
pagefind: false
description: Move the first local state into platform-bootstrap, prove the copy and verify a zero-change remote run before enabling GitHub.
---

To move projects, teams and workspace state from another service, see [Import from HCP Terraform or Terraform Enterprise](/start/import/).

This procedure applies only to [legacy installations](/operations/legacy/). Set `legacy_cli` to the absolute path of its original CLI. The destination is the original, empty `platform-bootstrap` workspace. If you already migrated, [verify the existing workspace](/operations/legacy-owner/) after [recovery](/operations/recovery/) or an [upgrade](/operations/legacy-upgrade/).

## 1. Stop other writers

Keep jobs, schedules and other operators out of the workspace through verification. Use the original operator machine and installer version. Adjust `platform` if you chose another location.

```sh
umask 077
platform="$HOME/platform-infra"
unset CLOUDFLARE_API_TOKEN TF_CLI_CONFIG_FILE TF_WORKSPACE TF_DATA_DIR
"$legacy_cli" status "$platform"
```

Expect `applied`. Confirm you revoked the temporary Cloudflare operator token at its issuer. Keep the original state and all private receipts intact.

## 2. Move the state once

If Terraform prompts for a new login, sign in through Access as the organization owner. On **Connect Terraform CLI?**, note the public label, such as `Terraform CLI · 12AB-34CD-56EF`, before choosing **Authorize CLI**. You will use it to revoke this login later.

```sh
"$legacy_cli" cutover "$platform"
```

The installer keeps this login under `$platform.private`. That directory and its `.terraform.d` directory must have mode `0700`. The credentials file must have mode `0600`.

The installer compares local state with `org.sha256`, checks the destination workspace ID and confirms it is unlocked and empty. It revokes setup access again, saves `before.tfstate` and the original `backend.tf` in the private directory, then writes the `cloud` block.

Review Terraform's migration prompt. Accept only the expected local copy into this workspace. Stop if the destination has state or the prompt describes another move. Never force a copy.

## 3. Verify before any other write

Cutover runs verification automatically. Repeat it immediately while the initial copy is still the only version.

```sh
"$legacy_cli" verify "$platform"
"$legacy_cli" status "$platform"
```

Expect a managed installation and an online service. Terraform @@TERRAFORM@@ gives the empty destination a new lineage at serial 1. The installer requires one finalized version with its recovery marker published. It compares state contents, allowing the new identity and unordered check maps. The private `migration.json` records both lineages, serials and SHA-256 digests plus the cloud version ID.

Expect a `state.force-push` audit entry for this first copy. [Terraform @@TERRAFORM@@ sends the force flag](https://github.com/hashicorp/terraform/blob/v@@TERRAFORM@@/internal/states/statemgr/migrate.go#L54-L60) after interactive confirmation, even for an empty destination. Check the actor, workspace and serial 1 against the receipt. Stop and investigate any additional force entry before proceeding.

Use the cloud identity from now on. The initial lineage change is specific to this first copy. Test [offline recovery](/operations/backup/) against the verified version before retiring any local backup.

If the infrastructure token stopped working after the organization apply, keep other writers stopped. After verification, follow the [managed token replacement procedure](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#replace-an-infrastructure-token) before starting a remote run. Preserve the original migration receipt and backup.

:::caution[If cutover was interrupted]
Keep writers stopped. Compare the local backup, backend configuration and remote history. Never restart installation. If the cloud block is in place and the same migration can safely resume, run the commands below. Stop on any unexpected prompt or conflicting evidence. If `status` already reports `verifying`, run only `verify`.

```sh
HOME="$platform.private" terraform -chdir="$platform" init -lockfile=readonly
"$legacy_cli" verify "$platform"
```
:::

## 4. Prove the first remote run changes nothing

Review the upload. Include `workspaces.tf`, `release.tf`, `installation.auto.tfvars`, the cloud `backend.tf`, inline modules, `.terraformignore` and provider lock file. Exclude all state, plans, backups, credentials, logs and the private sibling.

Start a normal remote run. This workspace denies speculative `terraform plan` requests.

```sh
env -i PATH="$PATH" HOME="$platform.private" CHECKPOINT_DISABLE=1 \
  terraform -chdir="$platform" apply
```

Expect zero changes and no approval prompt. Stop if any change appears. Never add `-auto-approve` or supply `TF_VAR_management_token`. The runner supplies a short-lived Terroir token per phase. Plan access to Terroir is read-only. The Cloudflare credential in state still has write access.

Preserve the initialized `$platform/.terraform` locally. Keep independent seed escrow and encrypted copies of `seeded`, the original `backend.tf`, `org.sha256`, `release.json` and `migration.json`. After the head, marker, offline recovery and zero-change run all pass, retire local state copies securely. Releases require the original `org.sha256` to match `migration.json`.

## 5. Enable protected main pushes

1. Commit only the reviewed generated root to a dedicated repository. Protect `main`, workflow changes and the deployment environment. Keep the push job disabled.
2. Uncomment the `main` rule inside `local.bootstrap_github` in `workspaces.tf` and fill it in with the repository, numeric repository and owner IDs, workflow filename and environment. Follow the [GitHub OIDC guide](/runs/github/). Review and merge this change.
3. From the reviewed revision in the operator root, repeat the remote `apply` above. Expect only the `platform-bootstrap/main` queue grant. Review the linked plan and approve that exact change as the organization owner in Terroir.
4. Repeat `apply` once more. Require zero changes before enabling the protected push job. Verify its first plan also shows zero changes. [Revoke the isolated owner login](/operations/legacy-owner/#revoke-the-isolated-login) when done.

The job publishes a plan and run link, then exits. An owner approves changes in Terroir. Keep PR trust, speculative runs, unattended triggers and auto-apply disabled for this workspace.

For later changes to team or organization tokens, the owner must select **Allow this apply to manage team and organization tokens** on that run. Leave it clear for other changes. Treat state as a secret because the provider stores issued tokens there.

Follow the [upgrade procedure](/operations/legacy-upgrade/) to deploy new code or activate Worker settings.

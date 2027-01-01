---
title: Import from HCP Terraform or Terraform Enterprise
description: Generate Terraform for projects, teams and workspaces, then copy and verify each workspace’s current state.
---

Move projects, teams and workspaces from HCP Terraform (Terraform Cloud) or Terraform Enterprise into one Terroir organization. Try the assistant locally with sample data first.

```sh
npx @@CLI@@ migrate --demo
```

**Preview.** Start with a nonproduction workspace on an [installed Terroir service](/start/install/). Keep production state on its current backend until the [live checks](/reference/compatibility/#what-still-needs-a-live-check) pass. The assistant copies the current Terraform v4 snapshot. Keep the source for previous versions and run history.

## 1. Scan the source

From the platform repository, use a trusted machine that can reach both services. Have your secret manager supply `TERROIR_SOURCE_TOKEN`. The source account needs visibility into the organization, projects, teams, workspaces and runs, full state read access and permission to lock workspaces. For the organization plan and transfer, inject a temporary Terroir owner user token through `TERROIR_OWNER_TOKEN` and set `TERROIR_OWNER_HOST` independently to your installation hostname. Keep the same token available in your secret manager until all transfers finish. A new login cannot resume a pending upload held by another token.

Replace `acme` with the source organization. Append `--dry-run --json` for a read-only inventory, or run this command to open the assistant.

```sh
npx @@CLI@@ migrate ./plans/terroir --from app.terraform.io --organization acme
```

For another source, set `TERROIR_SOURCE_HOST` to the exact hostname you pass to `--from`. If Enterprise stores state on separate hosts, verify them before adding `--artifact-hosts files.example.org,storage.example.org`. Use `--no-browser` to open the printed local link yourself. Keep that link private.

## 2. Review the Terraform

Select the projects, teams and workspaces to import. Compare counts with the source, check [version support](/reference/compatibility/#client-versions) and resolve blockers. Generate and review `plans/terroir/migration_<hash>.tf`. It uses `hashicorp/tfe` with source IDs as stable keys. Terroir reuses the default project and skips the owners team.

An older patch within a supported minor release is blocked by default. After checking each configuration’s `required_version`, add `--upgrade-patches` to propose the tested patch in the same minor release. The source pin stays unchanged. The assistant never selects a lower version or resolves a version range.

Queue one organization plan in the assistant or run `npx @@CLI@@ apply ./plans/terroir` once. Review and approve the exact run in `platform-bootstrap`. The assistant reads its output to match source and destination workspace IDs. Keep the generated file in Git. Leave target workspaces empty and unused until transfer completes.

## 3. Transfer state

Pause automation and other writers on both sides. Finish or discard pending runs and resolve failed writes. If the source advanced while you reviewed the plan, select **Refresh unstarted states** and check the new serials. This leaves started transfers pinned to their original snapshots. Start the transfer in the assistant.

The source must expose the lock reason on workspace reads. Older Terraform Enterprise installations may omit it. An interruption can leave either workspace locked, so inspect both sides before continuing.

For each workspace, the CLI locks both sides, checks the source version and uploads the original bytes. It downloads the copy and verifies SHA-256, lineage and serial. Empty workspaces stay empty. **Terroir unlocks the verified destination and leaves the source locked.**

## 4. Switch writers

Recreate [team memberships and grants](/workspaces/access/), [variables and output sharing](/workspaces/variables/) and [cloud credentials](/runs/credentials/). Review `terraform_remote_state`, `tfe_outputs` and [`terraform.workspace`](/workspaces/provider/#select-a-deployment-target). Update the application’s `cloud` block in a clean checkout of the last applied revision. Run `terraform login <host>`, `terraform init` and `terraform plan`. Require no changes for each imported state before enabling [GitHub Actions](/runs/github/). Retire old automation and revoke temporary credentials.

## Resume an interrupted transfer

Keep writers paused. Check the original run and both locks. Keep the generated Terraform unchanged. Rerun the same migration command with `--resume`, the original credentials and the private checkpoints in `~/.terroir/migrations/`. Keep checkpoints outside Git. The assistant checks the recorded workspace and state IDs before it retries an upload or verifies a completed copy. If a lock, state version or digest conflicts, stop and reconcile before retrying. Never force an overwrite or unlock both copies.

## Terminal workflow

Add `--generate` to the migration command to write Terraform for the full visible inventory. A blocked workspace stops generation. Use the assistant to select a subset. Review the file, run `npx @@CLI@@ apply ./plans/terroir` and approve the organization plan in Terroir. After stopping all writers, run the original migration command with `--resume --transfer --writers-stopped` in place of `--generate`. Add `--json` for machine-readable results. To open the same checkpoint in the assistant, use `--resume` alone.

## Large state files

The assistant buffers each file in memory and caps it at **256 MiB**. The service defaults to **95 MiB** per request. To raise that limit, verify the hostname and every proxy first. In `plans/terroir/terroir.json`, set `verifiedBodyLimitBytes` to the lowest verified limit and `maxBodyBytes` to the desired size in bytes, at most that limit. Deploy with `install` for a new service or [`upgrade`](/operations/upgrade/) for an existing one. [Output, inline upload and archive limits](/reference/compatibility/#operational-defaults) still apply. Test the first remote plan separately. The runner limits the saved plan and `terraform show -json` output to 32 MiB each.

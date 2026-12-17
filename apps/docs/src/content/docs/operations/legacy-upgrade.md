---
title: Legacy upgrades
pagefind: false
description: Deploy the new core, review one bootstrap plan and verify the gateway without moving state.
---

Follow this page only for a [legacy installation](/operations/legacy/) that already has the original operator directory. Set `legacy_cli` to the path of the original signed CLI. Use `upgrade` only for a compatible signed target. For a settings or cloud grant change on the **same** version, use [manual maintenance](#manual-maintenance).

Schedule downtime with the organization owner available to approve the plan. The CLI deploys the core before Terraform plans against the new API. The bootstrap workspace keeps its normal backend, state history and runner. The UI and ordinary runs stay paused through approval and verification.

## Preflight

1. Check [compatibility and open release checks](/reference/compatibility/). Confirm the target release is published and signed. Use the original machine, [installation tools](/operations/legacy/) and reviewed platform root. Keep independent Cloudflare administrator access.
2. [Save recovery evidence](/operations/backup/#save-the-recovery-evidence). Preserve `$platform.private`, including `release.json`, `seeded`, `migration.json` and `org.sha256`. If you still keep `before.tfstate`, its digest must match the original receipt.
3. Pause repository automation and other writers. Resolve pending approvals and [interrupted applies](/operations/recovery/) first. Review every Terraform file before uploading it. Plan code can use the [Cloudflare credential in state](/reference/trust/#why-bootstrap-needs-stricter-controls).

Use only a compatible signed version newer than the running service. Downgrades are unsupported. Keep this shell and the same target through verification.

```sh
umask 077
platform="$HOME/platform-infra"
host="tf.example.org"
target="REPLACE_WITH_COMPATIBLE_SIGNED_VERSION"
unset TF_CLI_CONFIG_FILE TF_WORKSPACE TF_DATA_DIR
npx "@terroir-infra/cli@$target" status "$platform"
```

Confirm the installation is managed and online. If an upgrade is already in progress, [resume that release](#resume-after-interruption). For lost backend metadata, [restore the operator root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#deploy-a-release-or-gateway-change). Stop on a migration prompt.

[Sign in as the owner](/operations/legacy-owner/#sign-in-as-the-owner). Supply `CLOUDFLARE_API_TOKEN` from the release secret manager for deployments. The optional [release root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/release/main.tf) can provision this token locally. Keep its state and credentials outside Terroir runners.

```sh
npx "@terroir-infra/cli@$target" upgrade "$platform" --dry-run
```

Review the release and file changes. This checks prerequisites. Terraform generates the actual plan only after the new core is running.

The CLI refreshes `release.tf`, `main.tf`, `domain.tf`, `org.tf`, bundled modules, `.terraformignore` and the provider lock. Resolve conflicts before starting. Keep your changes in `workspaces.tf` and other files you own. The upgrade archive includes root `.tf` and `.tf.json` files, module configurations under `modules/`, the provider lock and `installation.auto.tfvars`. Check for dependencies on scripts, templates, symlinks or extra variable files that the upgrade archive cannot carry.

## Start maintenance and review the plan

```sh
npx "@terroir-infra/cli@$target" upgrade "$platform"
```

| Phase | What happens |
| --- | --- |
| Drain | The owner starts maintenance. Existing work can checkpoint and unlock. The CLI waits for a clear scan. |
| Deploy core | Apply database migrations, deploy the control plane and runner, and leave the old private gateway in place. |
| Configure | Refresh the release files and admit a single bootstrap run for this upgrade. The plan can read Terroir configuration. |
| Verify | After a successful run, check state publication and unlock, deploy the gateway from the committed manifest and verify the result before reopening the service. |

When approval is needed, expect exit code **3**. Record the upgrade ID, run ID and saved plan SHA-256. Review the resource actions and addresses in the terminal. The summary hides values. Check the actual file diff for workspace identities, access changes and [cloud grants](/runs/credentials/). A run can require approval even if there are no resource changes. If you cannot account for every change, [discard the plan](#owner-api-during-an-upgrade).

## Approve the exact run

Substitute the reviewed run ID. Use the same organization owner, operator directory and target release. For a JSON result, inspect `reviewedPlan.sha256` and `reviewedPlan.operations` alongside the file diff. Keep team or organization token changes separate. They require [explicit token management permission](/runs/approvals/#make-one-decision).

```sh
npx "@terroir-infra/cli@$target" upgrade "$platform" --resume --approve run-REPLACE
```

Wait for verification. The CLI can restore previously enabled grants only when the workspace, project, phase, audience and cloud targets still match and a live exchange succeeds. Once maintenance ends, inspect the deployed versions, Access login and runner image. [Verify and enable new or changed grants](/runs/credentials/#3-deploy-verify-and-enable) before relying on them. Clear the deployment token environment variable with `unset CLOUDFLARE_API_TOKEN`.

Review and commit the generated release files, bundled modules and provider lock to the protected platform repository. Exclude the private directory and any state, backup or log files. Run the [zero-change check](/operations/legacy-owner/#check-the-remote-run), save the new state receipt and [revoke the owner login](/operations/legacy-owner/#revoke-the-isolated-login) before restarting automation. GitHub Action pins can stay on their reviewed commits.

## Resume after interruption

Keep maintenance enabled. Restore the same environment and owner credentials. The regular `release` and `gateway` commands are unavailable during an active upgrade. Verify the earlier process stopped. Inspect the existing attempt before continuing.

```sh
npx "@terroir-infra/cli@$target" status "$platform" --json
```

Resume with the same release and operator files.

```sh
npx "@terroir-infra/cli@$target" upgrade "$platform" --resume
```

A resume can continue deployment, queue a plan or complete verification. It never approves a plan by itself. If the CLI reports a stale `$platform.private/upgrade.lock`, remove it only after proving that no other operator process is using it. Never force-unlock a live Terraform writer.

Use an explicit retry only when the CLI requests it. Pass the **upgrade ID** shown by the CLI.

- **Core deployment interrupted.** Confirm maintenance is still active, the previous process stopped, and the deployment target and migrations are correct. A retry can deploy the core again with the release token even when the API is offline.
- **Failed or discarded run.** Check the original run, checkpoints and actual resources. Resolve [uncertain changes](#owner-api-during-an-upgrade). Correct the operator configuration and request a fresh plan. Record the new upgrade ID and review the new run separately.

```sh
npx "@terroir-infra/cli@$target" upgrade "$platform" --resume --retry UPGRADE_ID
```

Preserve the original receipts and `$platform.private/upgrade.json`. Never use initial `cutover` or `verify` to recover an upgrade.

### Owner API during an upgrade

The normal UI is paused. Use the original owner login for these API calls. Confirm the installation hostname and keep shell tracing off. Use `curl` and `jq` to avoid putting the token in a command argument.

```sh
terroir_owner_api() {
  path_suffix=$1
  shift
  jq -er --arg host "$host" \
    '.credentials[$host].token | select(startswith("tfc_u_")) | "Authorization: Bearer \(.)"' \
    "$platform.private/.terraform.d/credentials.tfrc.json" |
    curl --disable --silent --show-error --fail --header @- \
      --header 'Content-Type: application/json' "$@" "https://$host/api/$path_suffix"
}
terroir_owner_api v1/admin/upgrade | jq '.upgrade'
```

Check the active `workspaceId` and `runId` against the reviewed installation and plan. Read the run again after a conflict or lost response.

- **Reject a plan.** Send `POST /api/v2/runs/<run-id>/actions/discard` with a comment. Confirm the run is discarded before a [fresh attempt](#resume-after-interruption).
- **Uncertain apply.** Read `GET /api/v2/runs/<run-id>` and inspect `data.attributes.recovery`. Verify the stop, inventory and current state independently. If you can keep the current checkpoint, use `POST /api/v2/workspaces/<workspace-id>/actions/reconcile` with the exact `receiptId`, `headId`, a `reason` and `acknowledge` set to `true`. This clears the incident without publishing a state change. Do not acknowledge it just to unblock the upgrade. If recovery needs a different checkpoint, preserve the evidence and keep writes paused.

For example, after confirming the plan must be discarded, substitute its ID and run the following commands.

```sh
terroir_owner_api v2/runs/run-REPLACE/actions/discard \
  --data '{"comment":"Correct the workspace configuration before retrying"}'
terroir_owner_api v2/runs/run-REPLACE | jq '.data.attributes.status'
```

## Manual maintenance

Use these steps **only for a same-version change outside an upgrade**. Match the CLI to the installed release. Use the original root, owner login, host and release token from [preflight](#preflight). You also need `curl` and `jq`.

The shell function below pipes its authorization header directly to curl. Use the exact installation hostname and keep shell tracing off.

```sh
terroir_maintenance() {
  jq -er --arg host "$host" \
    '.credentials[$host].token | select(startswith("tfc_u_")) | "Authorization: Bearer \(.)"' \
    "$platform.private/.terraform.d/credentials.tfrc.json" |
    curl --disable --silent --show-error --fail --header @- "$@" \
      "https://$host/api/v1/admin/maintenance"
}
terroir_maintenance --request PUT --header 'Content-Type: application/json' \
  --data '{"enabled":true}'
```

Record `revision`. Repeat the following request until every page is clear. Each poll checks up to 200 workspaces. A blocked page repeats.

```sh
terroir_maintenance
```

Proceed only with the same revision, `enabled: true`, `ready: true`, `partial: false` and empty `blockers`. Stop on a timeout, error or revision change.

Maintenance survives restarts. It blocks new dispatches, locks, rollbacks and staged adoptions. Existing writers can checkpoint and unlock. Never force-unlock a live writer. Verify uncertain stops and use [run recovery](/operations/recovery/) before retrying an interrupted apply.

### Only for core settings

After an approved Terraform change to Worker settings, deploy the installed core with the new bindings.

```sh
"$legacy_cli" release "$platform"
```

### Only for a gateway change

Keep maintenance enabled. Review the manifest against the intended [cloud grants](/runs/credentials/).

```sh
HOME="$platform.private" terraform -chdir="$platform" output -json gateway_manifest
```

Revoke existing grants before deploying the gateway. Compare the reported SHA-256 with the independently calculated digest.

```sh
"$legacy_cli" gateway "$platform"
"$legacy_cli" gateway-digest "$platform.private/gateway.json"
```

An owner must verify a live exchange before enabling each grant.

### Verify and reopen manually

```sh
"$legacy_cli" probe "$platform"
terroir_maintenance
```

Check the same drained revision, deployed Worker versions, rollout status, bindings, Access sign-in and runner image. If any result is uncertain, **leave maintenance enabled**. Inspect migration history and active versions before retrying.

Once verified, reopen admission and confirm `enabled: false`.

```sh
terroir_maintenance --request PUT --header 'Content-Type: application/json' \
  --data '{"enabled":false}'
unset CLOUDFLARE_API_TOKEN
```

Keep the isolated owner login for the [zero-change remote check](/operations/legacy-owner/#check-the-remote-run). Revoke that login when finished. Resume other writers and replan discarded work only after the check passes.

---
title: Upgrade Terroir
description: Preview release changes, deploy under maintenance and approve the exact bootstrap plan.
---

Use the **target** CLI version on a reviewed checkout of your platform project. The backend, organization and state history stay in place. For a project with a `.private` sibling, use [legacy upgrades](/operations/legacy-upgrade/).

## Run the upgrade

To upgrade an older installation, run the following from the repository root. Substitute the published target and keep that version through verification. A prerelease can upgrade to the stable release of the same version. It cannot upgrade to another prerelease of that same version.

```sh
target=@@RELEASE@@
npx "@terroir-infra/cli@$target" upgrade ./plans/terroir
```

The CLI updates the bundled Terraform modules and provider lock in place. Your own Terraform stays intact. Sign in as the owner, review the remote plan in your terminal and confirm the exact run when prompted. The same command waits for the apply and checks the service. You do not need a local Terraform installation.

## Before you start

Schedule downtime with the owner available. Pause repository automation, resolve [interrupted writes](/operations/recovery/) and [save recovery evidence](/operations/backup/#save-the-recovery-evidence). Check that you can still sign in to Cloudflare independently. Review the [release status](/reference/compatibility/) and use a [temporary deployment credential](/reference/setup/#authorize-deployment).

The first upgrade from a release whose login does not identify the server needs an owner token instead of the browser login. [Get that token](/operations/troubleshooting/#installation-stopped) before you start.

To preview file changes offline first, add `--dry-run`.

```sh
target=@@RELEASE@@
npx "@terroir-infra/cli@$target" upgrade ./plans/terroir --dry-run
```

Review generated file changes. Keep your resources in `workspaces.tf` or separate Terraform files. Resolve conflicts before starting. Terraform can produce the real plan only after the new service is running.

## Review the plan

Before the maintenance starts, an upgrade from a release without [AI agents](/workspaces/agents/) adds one Access application to your Cloudflare account, for the path `/mcp`. It has the same policy as the dashboard. Agents stay off until an admin allows them.

The service pauses ordinary work and drains writers. The CLI deploys the core, refreshes generated files and admits one bootstrap run. The normal UI stays paused. Check the reported upgrade ID, run ID and plan alongside the reviewed configuration diff. Pay attention to changes in access, workspace identities and [cloud grants](/runs/credentials/). Even a run without resource changes can need approval.

If you stopped at the prompt or ran without a terminal, the owner can approve separately. Use the reviewed run ID and the same directory.

```sh
npx "@terroir-infra/cli@$target" upgrade ./plans/terroir --resume --approve run-REPLACE
```

Wait for publication, unlock, private gateway deployment and service verification. Verify the expected release, sign-in and [cloud grants](/runs/credentials/#3-deploy-verify-and-enable). Revoke the deployment token at Cloudflare. Review and commit the release lock, generated files and modules. Require a [zero-change run](/operations/recovery/#check-the-remote-run) before resuming automation.

Applies made before this version have no record of covering the whole configuration. In each workspace with automatic scheduled or triggered applies, the next such plan with changes waits for one approval, unless someone applies the whole configuration first.

### If cloud access stays off

The upgrade turns previously enabled [cloud grants](/runs/credentials/) off while it replaces the gateway, then checks each one and turns it back on. If an AWS or Google Cloud account does not accept the check, the upgrade still finishes. It leaves that grant off and prints a warning with the workspace and audience. Runs of that workspace phase get no cloud credentials until you turn the grant back on.

1. Repair the trust in the cloud account. Compare the issuer, subject and audience with the [cloud identity setup](/runs/credentials/#1-prepare-the-cloud-identity).
2. As the owner, open **OIDC → Workload identity**. Compare the deployed digest and choose **Verify & enable** for that workspace and phase.

The same page shows every grant that is still off as **Disabled**.

## Resume after interruption

Confirm the previous process stopped. Keep other writers paused. Use the same target, reviewed directory and owner identity. Keep the local `.terroir` upgrade journal through verification.

```sh
npx "@terroir-infra/cli@$target" status ./plans/terroir
npx "@terroir-infra/cli@$target" upgrade ./plans/terroir --resume
```

Resuming does not grant approval. A failed deployment or uncertain apply needs inspection before a retry. Keep maintenance active until you can identify the original operation and verify its outcome.

### Owner API during an upgrade

Use a trusted client with a temporary owner token on the installation hostname. Read `GET /api/v1/admin/upgrade`. Check the active workspace and run IDs against your reviewed plan. Read `GET /api/v2/runs/<run-id>` after any conflict or lost response.

- To discard the plan, send `POST /api/v2/runs/<run-id>/actions/discard` with a comment and confirm the resulting status.
- For an uncertain apply, inspect `data.attributes.recovery` and verify the stop, inventory and checkpoint independently. If the current checkpoint is usable, send `POST /api/v2/workspaces/<workspace-id>/actions/reconcile` with the exact `receiptId`, `headId`, a `reason` and `acknowledge` set to `true`. If you need a different checkpoint, keep the evidence and writers fenced.

## Manual maintenance

For a gateway change at the same version, revoke existing grants before replacing the manifest. Use the upgrade procedure above with the **installed** version as the target. Review the gateway manifest against the intended workspace, project, phase, audience and cloud identity. [Verify and enable](/runs/credentials/#3-deploy-verify-and-enable) each new or changed grant before relying on it.

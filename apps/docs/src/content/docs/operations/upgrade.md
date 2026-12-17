---
title: Upgrade Terroir
description: Preview release changes, deploy under maintenance and approve the exact bootstrap plan.
---

Use the **target** CLI version on a reviewed checkout of your platform project. The backend, organization and state history stay in place. For a project with a `.private` sibling, use [legacy upgrades](/operations/legacy-upgrade/).

## Preflight

Schedule downtime with the owner available. Pause repository automation, resolve [interrupted writes](/operations/recovery/) and [save recovery evidence](/operations/backup/#save-the-recovery-evidence). Check that you can still sign in to Cloudflare independently. Review the [release status](/reference/compatibility/) and use a [temporary deployment credential](/reference/setup/#authorize-deployment).

The example uses `0.0.2` as a placeholder. Substitute the published target. Keep that version through verification.

```sh
target=0.0.2
npx "@terroir-infra/cli@$target" upgrade ./platform --dry-run
```

Review generated file changes. Keep your resources in `workspaces.tf` or separate Terraform files. Resolve conflicts before starting. Terraform can produce the real plan only after the new service is running.

## Start maintenance and review the plan

```sh
npx "@terroir-infra/cli@$target" upgrade ./platform
```

The service pauses ordinary work and drains writers. The CLI deploys the core, refreshes generated files and admits one bootstrap run. The normal UI stays paused. Check the reported upgrade ID, run ID and plan alongside the reviewed configuration diff. Pay attention to changes in access, workspace identities and [cloud grants](/runs/credentials/). Even a run without resource changes can need approval.

## Approve the exact run

When the CLI requests approval, substitute the reviewed run ID.

```sh
npx "@terroir-infra/cli@$target" upgrade ./platform --resume --approve run-REPLACE
```

Wait for publication, unlock, private gateway deployment and service verification. Verify the expected release, sign-in and [cloud grants](/runs/credentials/#3-deploy-verify-and-enable). Revoke the deployment token at Cloudflare. Review and commit the release lock, generated files and modules. Require a [zero-change run](/operations/recovery/#check-the-remote-run) before resuming automation.

## Resume after interruption

Confirm the previous process stopped. Keep other writers paused. Use the same target, reviewed directory and owner identity. Keep the local `.terroir` upgrade journal through verification.

```sh
npx "@terroir-infra/cli@$target" status ./platform
npx "@terroir-infra/cli@$target" upgrade ./platform --resume
```

Resuming does not grant approval. A failed deployment or uncertain apply needs inspection before a retry. Keep maintenance active until you can identify the original operation and verify its outcome.

### Owner API during an upgrade

Use a trusted client with a temporary owner token on the installation hostname. Read `GET /api/v1/admin/upgrade`. Check the active workspace and run IDs against your reviewed plan. Read `GET /api/v2/runs/<run-id>` after any conflict or lost response.

- To discard the plan, send `POST /api/v2/runs/<run-id>/actions/discard` with a comment and confirm the resulting status.
- For an uncertain apply, inspect `data.attributes.recovery` and verify the stop, inventory and checkpoint independently. If the current checkpoint is usable, send `POST /api/v2/workspaces/<workspace-id>/actions/reconcile` with the exact `receiptId`, `headId`, a `reason` and `acknowledge` set to `true`. If you need a different checkpoint, keep the evidence and writers fenced.

## Manual maintenance

For a gateway change at the same version, revoke existing grants before replacing the manifest. Use the upgrade procedure above with the **installed** version as the target. Review the gateway manifest against the intended workspace, project, phase, audience and cloud identity. [Verify and enable](/runs/credentials/#3-deploy-verify-and-enable) each new or changed grant before relying on it.

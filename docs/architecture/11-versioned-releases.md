# Versioned releases

One organization owner runs `terroir upgrade`. Deploy the core first, then run one approved bootstrap apply against the new API. Keep the existing backend and state throughout. See the [upgrade runbook](../../apps/docs/src/content/docs/operations/upgrade.md) and [publishing guide](../release.md).

## Publish

- One `VERSION` pins the npm CLI, Terraform modules and service. Start at `0.0.1`. `pnpm release:bump` prepares the next patch and shows the diff. Defer SemVer guarantees.
- A [manual GitHub workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) publishes the checked-in version from one `main` commit. Serialize releases. Check version agreement, CLI initialization and template refresh from the first and previous releases. Qualify live upgrades separately.
- Tag `v0.0.1`, [publish to npm](https://docs.npmjs.com/trusted-publishers/) and publish the SHA-256 manifest last. Pin the CLI, modules, migrations, Workers, UI and runner image by digest. Never overwrite artifacts or deploy customer installations.
- Ship both Actions at that tag. Callers upgrade independently by commit SHA. Keep exchange, upload, run and approval APIs additive. Test current and previous Action bundles against HTTP fixtures. A live smoke is a separate check.

Trust the selected npm publisher and version. A digest detects changed bytes, but a compromised publisher can replace both payload and checksum. Record digests in `terroir.lock.json` and reject changes to a locked version. [Source installs](../../apps/docs/src/content/docs/start/source.md) record the checkout identity and content digests. Legacy signed installations retain their original key pin. Never authorize an implicit change in release source.

## CLI contract

```sh
npx @terroir-infra/cli@0.0.1 init ./platform
npx @terroir-infra/cli@0.0.1 install ./platform
npx @terroir-infra/cli@0.0.1 status ./platform --json

# On an installed platform
npx @terroir-infra/cli@0.0.2 upgrade ./platform --dry-run
npx @terroir-infra/cli@0.0.2 upgrade ./platform
# After an interruption
npx @terroir-infra/cli@0.0.2 upgrade ./platform --resume
```

One `terroir` binary handles [bootstrap](../../apps/docs/src/content/docs/start/install.md), upgrades and offline recovery without a checkout. Each `--help` gives prerequisites, examples, side effects and recovery. Redacted `--json` returns `phase`, `desired`, `running`, `blockers` and `nextCommand`. Exit codes are 0 success, 1 failure, 2 usage and 3 blocked. Never pass secrets as arguments.

## Upgrade in maintenance

Preflight the pinned release and digests, installation identity, archive and core prerequisites. Preserve operator HCL and reject conflicting edits. `--dry-run` reports these checks and the proposed file changes. The real Terraform plan needs the new API.

1. **Drain.** Record the upgrade ID, release digest and maintenance revision. Pause the UI, schedules and ordinary mutations. [Drain active work](../../apps/control-plane/MAINTENANCE.md). Keep owner recovery and existing checkpoint and unlock paths available.
2. **Upgrade the core.** The CLI runs cumulative D1 migrations and deploys the control plane, UI, Durable Objects, Workflows and runner with the existing core bindings. Verify the API. The bootstrap plan exercises the new runner. Bootstrap must work without calling the old OIDC Worker. A release must arrange any new mandatory core dependencies before this step.
3. **Configure.** Refresh the bundled modules and provider lock. Admit only the pinned bootstrap run for this upgrade and configuration digest. Enforce the exception at both API admission and runner dispatch. Plan with read access. The owner approves the exact plan through the CLI. Apply can update memberships, workspaces and the private gateway manifest. The CLI deploys the gateway from committed state. Keep Worker deployment credentials in the operator CLI, which handles only the verified release and approved bindings.
4. **Verify.** Require final state publication, unlock, the expected Worker versions and binding digest. Restore previously approved, unchanged grants after a successful exchange. Changed grants need new approval. Reopen admission and the UI. On failure stay in maintenance. Resume from verified progress and reconcile any uncertain apply before retrying.

## Workspace configuration

Declare each workspace and its settings in the operator-owned [workspaces.tf](../../tools/bootstrap/scaffold-template.ts). The [small organization](../../infra/examples/small-org.tf.example) shows how project IDs, team access and drift schedules connect. Each [GitHub rule](../../infra/examples/github-rule.tf.example) and [cloud grant](../../infra/examples/cloud-grant.tf.example) references its workspace directly.

The generated [org.tf](../../tools/bootstrap/scaffold-template.ts) passes `local.gateway_grants` and the pinned release to the [gateway module](../../infra/bootstrap/modules/terroir-cloud-grant-gateway/main.tf). Adding an AWS target changes the gateway manifest and private gateway bindings. The core keeps its existing gateway service binding.

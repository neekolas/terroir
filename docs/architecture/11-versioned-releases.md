# 11 — Versioned releases

One [`VERSION`](../../VERSION) pins the npm CLI, Terraform modules, both Workers and the runner image. One organization owner runs `terroir upgrade`, which deploys the core first and then runs one approved bootstrap apply against the new API. The backend and state stay in place throughout.

This chapter covers the design. Use the [upgrade runbook](../../apps/docs/src/content/docs/operations/upgrade.md) to operate an installation and the [publishing guide](../../.agents/skills/publish-release/SKILL.md) to publish.

## Publish

- Versions are `MAJOR.MINOR.PATCH`. The person who starts a release chooses its size, and the workflow counts from the last stable version on npm. Versions carry no SemVer guarantees yet.
- A [manual workflow](../../.github/workflows/release.yml) builds one `main` commit with that version set. It can instead publish a prerelease, which is the next patch with the short commit added. Releases are serialized. It checks version agreement, CLI initialization and template refresh from the first and previous releases. It cannot verify a live upgrade.
- Code from earlier releases runs in its own read-only job on a copy of the release files. The publishing job uses the original files and is the only one that needs approval.
- A stable tag names a commit that only sets the version on top of the built `main` commit. The manifest and npm provenance name the `main` commit. Commits merged while the release waits for approval don't stop it and stay out of it. A run must create its tag within 24 hours of its start.
- After a stable release, a GitHub App commits the version to `main`. The release is complete even if this step fails. Repeating it never lowers the version on `main`.
- The workflow tags the version, publishes to npm and publishes the SHA-256 manifest last. A repository ruleset keeps version tags from moving, and the workflow checks the tag before and after it publishes the manifest. The CLI, modules, migrations, Workers, UI and runner image are pinned by digest. Artifacts are never overwritten and customer installations are never deployed.
- The manual and `llms.txt` use the release version and Action commit. The same static files ship in the docs package, a ZIP with its SHA-256 in `terroir.json`, and the optional GitHub Pages deployment after publication.
- Both Actions ship at that tag. Callers upgrade independently by commit SHA, so exchange, upload, run and approval APIs change only by addition. The workflow runs the current and previous Action bundles against HTTP fixtures.

Trust the selected npm publisher and version. A digest detects changed bytes, but a compromised publisher can replace both payload and checksum. `terroir.lock.json` records digests and rejects changes to a locked version. [Source installs](../../apps/docs/src/content/docs/start/source.md) record the checkout identity and content digests. Legacy signed installations keep their original key pin. A change of release source is never implicit.

## CLI contract

One `terroir` binary handles [installation](../../apps/docs/src/content/docs/start/install.md), upgrades and offline recovery without a checkout. The [CLI reference](../../apps/docs/src/content/docs/reference/cli.md) lists commands and flags, and each `--help` gives prerequisites, examples, side effects and recovery.

Redacted `--json` output returns `phase`, `desired`, `running`, `blockers` and `nextCommand`, as defined in [cli-types.ts](../../apps/cli/src/cli-types.ts). Exit codes are 0 success, 1 failure, 2 usage and 3 blocked. Secrets are never passed as arguments.

## Upgrade in maintenance

Preflight checks the pinned release and digests, installation identity, archive and core prerequisites. It preserves operator HCL and rejects conflicting edits. `--dry-run` reports these checks and the proposed file changes. The real Terraform plan needs the new API.

1. **Drain.** Record the upgrade ID, release digest and maintenance revision. Pause the UI, schedules and ordinary mutations. [Drain active work](../../apps/control-plane/MAINTENANCE.md). Owner recovery and existing checkpoint and unlock paths stay available.
2. **Upgrade the core.** The CLI runs cumulative D1 migrations and deploys the control plane, UI, Durable Objects, Workflows and runner with the existing bindings, then verifies the API. The bootstrap plan exercises the new runner. Bootstrap never calls the old gateway Worker. A release with a new mandatory dependency must arrange it before this step.
3. **Configure.** Refresh the bundled modules and provider lock. Admit only the pinned bootstrap run for this upgrade and configuration digest, enforced at both API admission and runner dispatch. The plan has read access. The owner approves the exact plan through the CLI. The CLI deploys the gateway from committed state. Worker deployment credentials stay in the operator's CLI.
4. **Verify.** Require final state publication, unlock, the expected Worker versions and binding digest. Previously approved, unchanged grants are restored after a successful exchange. A grant whose exchange fails stays off and is reported, without holding the upgrade. Changed grants need new approval. Then reopen admission and the UI. On failure, stay in maintenance, resume from verified progress and reconcile any uncertain apply before retrying.

## Workspace configuration

Each workspace and its settings live in the operator-owned [workspaces.tf](../../tools/bootstrap/scaffold-template.ts). The [small organization](../../infra/examples/small-org.tf.example) shows how project IDs, team access and drift schedules connect. Each [GitHub rule](../../infra/examples/github-rule.tf.example) and [cloud grant](../../infra/examples/cloud-grant.tf.example) references its workspace directly.

The generated [org.tf](../../tools/bootstrap/scaffold-template.ts) passes `local.gateway_grants` and the pinned release to the [gateway module](../../infra/bootstrap/modules/terroir-cloud-grant-gateway/main.tf). Adding an AWS target changes the gateway manifest and private gateway bindings. The core keeps its existing gateway service binding.

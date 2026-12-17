# Versioned releases

**Proposal.** Terraform selects the version. An owner deploys it externally after the bootstrap apply finishes. Until this ships, use the [current runbook](../../infra/bootstrap/README.md#deploy-a-release-or-gateway-change).

## Publish

- One `VERSION` pins the npm CLI, Terraform modules and service. Start at `0.0.1`. `pnpm release:bump` prepares the next patch and shows the diff. Defer SemVer guarantees.
- A [manual GitHub workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) publishes the checked-in version from one `main` commit. Serialize releases. Check version agreement, a clean install and an upgrade from the previous release.
- Tag `v0.0.1`, [publish to npm](https://docs.npmjs.com/trusted-publishers/) and publish a signed manifest last. Pin the CLI, modules, migrations, Workers, UI and runner image by digest. Never overwrite artifacts or deploy customer installations.
- Ship both Actions at that tag. Callers upgrade independently by commit SHA. Keep exchange, upload, run and approval APIs additive. Test current and previous Action bundles against the new service.

## CLI contract

```sh
npx @terroir/cli@0.0.1 init ./platform
pnpm dlx @terroir/cli@0.0.1 status ./platform --json

# On an installed platform
npx @terroir/cli@0.0.2 upgrade ./platform --dry-run
npx @terroir/cli@0.0.2 upgrade ./platform
# Merge, approve and wait for Terraform to finish.
npx @terroir/cli@0.0.2 promote ./platform
```

One `terroir` binary handles [bootstrap](../../tools/bootstrap/lifecycle.ts), upgrades and offline recovery without a checkout. Each `--help` gives prerequisites, examples, side effects and recovery. Redacted `--json` returns `phase`, `desired`, `running`, `blockers` and `nextCommand`. Exit codes are 0 success, 1 failure, 2 usage and 3 blocked. Never pass secrets as arguments.

## Upgrade one release at a time

1. **Prepare.** Verify the release. Refresh bundled modules, manifest and provider lock. Preserve operator HCL and resource addresses. Reject conflicting edits. Bundling adds Git churn but avoids private Git credentials on runners.
2. **Apply.** The current service plans on merge. After owner approval, the platform module records the target version and digest in `terraform_data` and a root output. Reject changes that could disrupt the running service.
3. **Promote.** Require success, finalized state and unlock. [Drain writers](../../apps/control-plane/MAINTENANCE.md). Recheck state ID, signed target and maintenance revision. Use separate deploy credentials. Migrate, deploy and verify both Workers, schema and a fresh runner before reopening. On failure keep maintenance enabled and resume externally. Roll back only with compatible storage.

**Why the extra step?** Deploying during apply risks breaking its own state and credential APIs. [Running containers keep their original image](https://developers.cloudflare.com/containers/configuration/scheduling-policy/) with [no guaranteed lifetime](https://developers.cloudflare.com/containers/faq/). The [ten-minute timer](../../apps/control-plane/src/runner.ts) covers controller inactivity only.

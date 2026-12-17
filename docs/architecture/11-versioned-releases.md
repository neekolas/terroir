# Versioned releases

**Proposal.** One owner runs `terroir upgrade`. Deploy the core first, then run one approved bootstrap apply against the new API. Keep the existing backend and state throughout. Until this ships, use the [current runbook](../../infra/bootstrap/README.md#deploy-a-release-or-gateway-change).

## Publish

- One `VERSION` pins the npm CLI, Terraform modules and service. Start at `0.0.1`. `pnpm release:bump` prepares the next patch and shows the diff. Defer SemVer guarantees.
- A [manual GitHub workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) publishes the checked-in version from one `main` commit. Serialize releases. Check version agreement, a clean install and upgrades from the previous release and the oldest supported installation.
- Tag `v0.0.1`, [publish to npm](https://docs.npmjs.com/trusted-publishers/) and publish a signed manifest last. Pin the CLI, modules, migrations, Workers, UI and runner image by digest. Never overwrite artifacts or deploy customer installations.
- Ship both Actions at that tag. Callers upgrade independently by commit SHA. Keep exchange, upload, run and approval APIs additive. Test current and previous Action bundles against the new service.

## CLI contract

```sh
npx @terroir-infra/cli@0.0.1 init ./platform
pnpm dlx @terroir-infra/cli@0.0.1 status ./platform --json

# On an installed platform
npx @terroir-infra/cli@0.0.2 upgrade ./platform --dry-run
npx @terroir-infra/cli@0.0.2 upgrade ./platform
# After an interruption
npx @terroir-infra/cli@0.0.2 upgrade ./platform --resume
```

One `terroir` binary handles [bootstrap](../../tools/bootstrap/lifecycle.ts), upgrades and offline recovery without a checkout. Each `--help` gives prerequisites, examples, side effects and recovery. Redacted `--json` returns `phase`, `desired`, `running`, `blockers` and `nextCommand`. Exit codes are 0 success, 1 failure, 2 usage and 3 blocked. Never pass secrets as arguments.

## Upgrade in maintenance

Preflight the signed release, supported migration path and core prerequisites. Preserve operator HCL and reject conflicting edits. `--dry-run` reports these checks and the proposed file changes. The real Terraform plan needs the new API.

1. **Drain.** Record the upgrade ID, release digest and maintenance revision. Pause the UI, schedules and ordinary mutations. [Drain active work](../../apps/control-plane/MAINTENANCE.md). Keep owner recovery and existing checkpoint and unlock paths available.
2. **Upgrade the core.** The CLI runs cumulative D1 migrations and deploys the control plane, UI, Durable Objects, Workflows and runner with the existing core bindings. Verify the API and a fresh runner. Bootstrap must work without calling the old OIDC Worker. A release must arrange any new mandatory core dependencies before this step.
3. **Configure.** Refresh the bundled modules and provider lock. Admit only the pinned bootstrap run for this upgrade and configuration digest. Enforce the exception at both API admission and runner dispatch. Plan with read access. The owner approves the exact plan through the CLI. Apply can update memberships, workspaces and the private OIDC Worker. Keep Worker deployment credentials in the operator CLI, which handles only the verified release and approved bindings.
4. **Verify.** Require final state publication, unlock, the expected Worker versions and binding digest. Verify cloud exchanges before activating grants. Reopen admission and the UI. On failure stay in maintenance. Resume from verified progress and reconcile any uncertain apply before retrying.

## Example for the proposed release

The generated root imports `acme` as `tfe_organization.this`, manages the reserved bootstrap workspace and pins `local.terroir_version`. Add two application workspaces. Only production plans may use the preconfigured AWS role.

```hcl
resource "tfe_project" "apps" {
  organization = tfe_organization.this.name
  name         = "apps"
}

locals {
  workspaces = {
    "api-dev" = {
      directory = "api/dev"
    }
    "api-prod" = {
      directory = "api/prod"
      cloud_grants = {
        plan = {
          aws = { roleArn = "arn:aws:iam::123456789012:role/api-prod-plan" }
        }
      }
    }
  }
}

module "workspaces" {
  source   = "./modules/terroir-workspace"
  for_each = local.workspaces

  project      = tfe_project.apps
  name         = each.key
  directory    = each.value.directory
  github_oidc  = try(each.value.github_oidc, {})
  cloud_grants = try(each.value.cloud_grants, {})
}

module "cloud_grant_gateway" {
  source  = "./modules/terroir-cloud-grant-gateway"
  release = local.terroir_version
  grants  = flatten(values(module.workspaces)[*].gateway_grants)
}
```

`for_each` keeps workspace addresses stable as entries are added. `values` collects the instances in key order. `flatten` combines their phase lists. The [current example](../../infra/examples/README.md#grant-access-to-a-cloud-provider) uses the same expression in `gateway_manifest` until the deployment module ships.

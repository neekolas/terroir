# Build a small organization

Start with the [installed root](../bootstrap/README.md#provision-the-service). The service creates one organization at startup. The first organization apply [imports it](../bootstrap/org.tf) as `tfe_organization.this`. Projects, teams and variable sets each reference `tfe_organization.this.name`. Workspaces inherit the organization from their project.

After checking the domain, just before running `npx @terroir-infra/cli@0.0.1 org "$platform"`, replace the initial [workspaces.tf](../bootstrap/workspaces.tf) with [small-org.tf.example](small-org.tf.example). Preserve any custom edits. Keep `local.bootstrap_github` empty through migration and verification.

Keep the generated `org.tf` in place. The installer activates it when it runs `org`. Expect one import and 19 creates, including the four reserved bootstrap resources. To start with just the platform, keep the empty workspace map and expect one import and four creates. You can add other `.tf` files later.

## Follow the references

| Declaration                        | Example use                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `tfe_organization.this.name`       | Set `organization` on `tfe_project.apps` and `tfe_team.developers`.                         |
| `tfe_project.apps`                 | Pass the whole project to [each workspace](../bootstrap/modules/terroir-workspace/main.tf). |
| `tfe_project.apps.id`              | Attach `tfe_variable_set.region` with `tfe_project_variable_set`.                           |
| `module.workspaces["api-prod"].id` | Grant the team read access with `tfe_team_access` or identify a run trigger destination.    |
| `tfe_team.developers.id`           | Use the same team for multiple grants. Membership is independent of the grants.             |

For multiple workspaces, use a configuration object keyed by stable workspace names. The [generated root](../bootstrap/org.tf) passes `local.workspaces` to `for_each`. Add `github_oidc` and `cloud_grants` to individual entries. Keep the reserved bootstrap workspace separate.

Each workspace defaults to Terraform 1.17.3, remote execution, manual approval and private state. Set `directory` relative to the uploaded repository, or omit it for a root-level configuration. The production workspace checks for drift daily at 06:00 UTC.

## Share outputs by reference

To let `api-dev` read the current outputs of `core-network`, set `workspace_consumers` in the `locals` block in `workspaces.tf`. Use a direct reference to the consumer. Looking up a computed key in the same module collection can cause a dependency cycle.

```hcl
workspace_consumers = {
  "core-network" = [module.workspaces["api-dev"].id]
}
```

List every approved consumer. Terraform reconciles the entire set on apply and removes grants added only in the browser. Removing the producer entry restores the empty set. Both organization-wide and project-wide sharing stay off. The grant includes **sensitive outputs**. A regular `tfe_outputs` data source can copy them into downstream state.

To also plan production after the network workspace commits a change, add a separate run trigger. This does not grant access to outputs. The API rejects cycles.

```hcl
resource "tfe_run_trigger" "network_to_production" {
  sourceable_id = module.workspaces["core-network"].id
  workspace_id  = module.workspaces["api-prod"].id
}
```

## Trust a GitHub repository

After [verifying self-management](../bootstrap/README.md#verify-self-management), protect the repository, workflow and environment using the [Actions checklist](../../actions/README.md). Read the immutable IDs with `gh api repos/acme/infra --jq '{repository_id:.id,owner_id:.owner.id}'`. Use decimal strings for both IDs.

Place [github-rule.tf.example](github-rule.tf.example) inside the **`"api-prod"` entry of `local.workspaces`**. Set your repository, IDs, workflow filename, ref, environment and allowed events. The example permits a production push to main to queue a plan. The job exits after posting the link. A person approves the apply in Terroir.

Use a separate rule with `permission = "plan"`, `events = ["pull_request"]` and `ref = "refs/pull/*/merge"` for trusted PRs only. Select a specific protected environment if required. Anyone who can supply plan code can read the workspace inputs. The repository ID alone cannot establish the contributor's identity. Keep PRs disabled for bootstrap.

Rule keys such as `main` are local to a workspace. A direct workflow uses the specified repository, filename and ref. For a reusable workflow, replace `workflow` with a full `workflow_ref` pinned to the reviewed commit. Terraform enables new rules by default. Use `enabled = false` to suspend a rule. The default token lifetime is 900 seconds. Set `token_ttl_seconds` to an integer from 60 through 900 to shorten it.

Pass the rule map directly. The module checks the supplied keys against its schema before planning a grant. A wrapper that first converts rules to an object type can [discard misspelled fields](https://developer.hashicorp.com/terraform/language/expressions/type-constraints#conversion-of-complex-types) before those checks run.

In **Settings → GitHub Actions callers → Test claims**, verify the desired event and try a different ref and permission. Check inherited project rules too. An omitted or disabled workspace rule cannot override a matching project grant.

### With a stock workspace resource

The [direct workspace example](direct-workspace.tf.example) uses `resource "tfe_workspace"` and attaches the [same trust module](../bootstrap/modules/terroir-github-oidc/main.tf). Pass the workspace resource as `workspace`. Use the same map as `github_oidc` under `rules`. Give each rule one Terraform owner.

Changing a rule's workspace changes its ID. Expect a replacement that removes the old rule first. After apply, check both workspaces in **GitHub Actions callers**. A workspace rename keeps its ID and updates the rule in place.

## Grant access to a cloud provider

GitHub trust controls who can submit a run. Outbound credentials use a separate [workspace input](../bootstrap/modules/terroir-workspace/gateway.tf). First set up the cloud identities in a **separate, trusted IAM root**. Start with dedicated test accounts. Live exchange and refresh checks are [still pending](../../docs/sprint/validation.md#release-gates).

| IAM root                                | Resources                                                                                                                        | Values to supply                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [AWS](aws-roles.tf.example)             | One IAM OIDC provider for the issuer. Four roles for the plan and apply phases of `api-dev` and `api-prod`.                      | `aws_account_id`, `cloudflare_account_id`, `gateway_worker_id` |
| [Google Cloud](google-roles.tf.example) | One workload identity pool and provider for `api-prod`. Separate service accounts and impersonation bindings for plan and apply. | `google_project`, `cloudflare_account_id`, `gateway_worker_id` |

Copy the example to `main.tf` in its own root. Copy the corresponding [AWS](../bootstrap/modules/terroir-oidc-aws/) or [Google](../bootstrap/modules/terroir-oidc-gcp/) module under `modules/`, preserving its directory name. Copy the module's `.terraform.lock.hcl` to the root. Keep this state separate from the platform and application states. Supply the deployed gateway Worker ID and edit the organization, project and workspace names to match. Run `terraform init -lockfile=readonly`, then review `terraform plan`. The examples establish trust only. Assign resource permissions separately.

AWS accepts [one provider per issuer URL in each account](https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreateOpenIDConnectProvider.html). If one already exists, keep its Terraform owner. Extend that resource's client IDs and pass its ARN to each module. Preserve every existing audience still in use. The limit is 100 client IDs per issuer and 255 characters per ID. [Google Cloud](https://cloud.google.com/iam/docs/reference/rest/v1/projects.locations.workloadIdentityPools.providers#Oidc) allows 256 characters per audience.

After the reviewed IAM apply, inspect `terraform output -json api_prod_grants`. Copy only the approved destinations into the platform root. For example, inside the `"api-prod"` entry of `local.workspaces`, grant only a read-only AWS plan role.

```hcl
cloud_grants = {
  plan = { aws = { roleArn = "arn:aws:iam::123456789012:role/api-prod-plan" } }
}
```

The generated [org.tf](../bootstrap/org.tf) already combines grants with the [cloud grant gateway module](../bootstrap/modules/terroir-cloud-grant-gateway/main.tf). No additional edit is needed.

```hcl
module "cloud_grant_gateway" {
  source  = "./modules/terroir-cloud-grant-gateway"
  release = local.terroir_version
  grants  = flatten(values(module.workspaces)[*].gateway_grants)
}
```

`values` orders the instances by workspace key. Each returns a list of grants, empty by default. `flatten` combines them into one list. The root publishes the desired software version in `terroir_version` and the validated grant list in `gateway_manifest`. The manifest's `version = 1` identifies its schema. Only the owner CLI deploys the Worker. Review each configured phase. Follow the [gateway deployment and verification steps](../bootstrap/README.md#deploy-a-release-or-gateway-change) before enabling any grant.

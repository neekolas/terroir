# Build a small organization

Start with the [installed root](../bootstrap/README.md#provision-the-service). The service creates one organization at startup. The first organization apply [imports it](../bootstrap/org.tf) as `tfe_organization.this`. Projects, teams and variable sets each reference `tfe_organization.this.name`. Each workspace names its organization and references its project by ID.

After checking the domain, just before running `npx @terroir-infra/cli@0.0.1 org "$platform"`, replace the initial [workspaces.tf](../bootstrap/workspaces.tf) with [small-org.tf.example](small-org.tf.example). Preserve any custom edits. Keep `local.bootstrap_github` empty through migration and verification.

Keep the generated `org.tf` in place. The installer activates it when it runs `org`. Expect one import and 19 creates, including the four reserved bootstrap resources. To start with just the platform, leave `workspaces.tf` unchanged and expect one import and four creates. You can add other `.tf` files later.

## Follow the references

| Declaration                        | Example use                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `tfe_organization.this.name`       | Set `organization` on `tfe_project.apps` and `tfe_team.developers`.                         |
| `tfe_project.apps`                 | Use `.id` as the `project_id` of each application workspace. |
| `tfe_project.apps.id`              | Attach `tfe_variable_set.region` with `tfe_project_variable_set`.                           |
| `tfe_workspace.api_prod.id` | Grant the team read access with `tfe_team_access` or identify a run trigger destination.    |
| `tfe_team.developers.id`           | Use the same team for multiple grants. Membership is independent of the grants.             |

Declare a `tfe_workspace` for each root and a `tfe_workspace_settings` for its execution and sharing policy. Reference the resource directly, for example `workspace_id = tfe_workspace.api_prod.id`. Keep the reserved bootstrap workspace in [org.tf](../bootstrap/org.tf).

The example pins Terraform 1.17.3, remote execution, manual approval and private state. Set `working_directory` relative to the uploaded repository, or omit it for a root-level configuration. The production workspace checks for drift daily at 06:00 UTC.

## Share outputs by reference

To let `api-dev` read the current outputs of `core-network`, change this argument in `tfe_workspace_settings.core_network`.

```hcl
remote_state_consumer_ids = [tfe_workspace.api_dev.id]
```

List every approved consumer. Terraform reconciles the entire set on apply and removes grants added only in the browser. Set the list to `[]` to revoke all consumers. Both organization-wide and project-wide sharing stay off. The grant includes **sensitive outputs**. A regular `tfe_outputs` data source can copy them into downstream state.

To also plan production after the network workspace commits a change, add a separate run trigger. This does not grant access to outputs. The API rejects cycles.

```hcl
resource "tfe_run_trigger" "network_to_production" {
  sourceable_id = tfe_workspace.core_network.id
  workspace_id  = tfe_workspace.api_prod.id
}
```

## Trust a GitHub repository

After [verifying self-management](../bootstrap/README.md#verify-self-management), protect the repository, workflow and environment using the [Actions checklist](../../actions/README.md). Read the immutable IDs with `gh api repos/acme/infra --jq '{repository_id:.id,owner_id:.owner.id}'`. Use decimal strings for both IDs.

Copy [github-rule.tf.example](github-rule.tf.example) to `github.tf` beside `workspaces.tf`. Its `workspace` argument references `tfe_workspace.api_prod`. Set your repository, IDs, workflow filename, ref, environment and allowed events. The example permits a production push to main to queue a plan. The job exits after posting the link. A person approves the apply in Terroir.

Use a separate rule with `permission = "plan"`, `events = ["pull_request"]` and `ref = "refs/pull/*/merge"` for trusted PRs only. Select a specific protected environment if required. Anyone who can supply plan code can read the workspace inputs. The repository ID alone cannot establish the contributor's identity. Keep PRs disabled for bootstrap.

Rule keys such as `main` are local to a workspace. A direct workflow uses the specified repository, filename and ref. For a reusable workflow, replace `workflow` with a full `workflow_ref` pinned to the reviewed commit. Terraform enables new rules by default. Use `enabled = false` to suspend a rule. The default token lifetime is 900 seconds. Set `token_ttl_seconds` to an integer from 60 through 900 to shorten it.

Pass the rule map directly. The module checks the supplied keys against its schema before planning a grant. A wrapper that first converts rules to an object type can [discard misspelled fields](https://developer.hashicorp.com/terraform/language/expressions/type-constraints#conversion-of-complex-types) before those checks run.

In **Settings → GitHub Actions callers → Test claims**, verify the desired event and try a different ref and permission. Check inherited project rules too. An omitted or disabled workspace rule cannot override a matching project grant.

### Another workspace

The [reports example](direct-workspace.tf.example) puts the workspace, its settings and the [trust module](../bootstrap/modules/terroir-github-oidc/main.tf) in a single file. Give each rule one Terraform owner.

Changing a rule's workspace changes its ID. Expect a replacement that removes the old rule first. After apply, check both workspaces in **GitHub Actions callers**. A workspace rename keeps its ID and updates the rule in place.

## Grant access to a cloud provider

GitHub trust controls who can submit a run. Outbound credentials use a separate [workspace grant module](../bootstrap/modules/terroir-workspace-grants/main.tf). First set up the cloud identities in a **separate, trusted IAM root**. Start with dedicated test accounts. Live exchange and refresh checks are [still pending](../../docs/sprint/validation.md#release-gates).

| IAM root                                | Resources                                                                                                                        | Values to supply                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [AWS](aws-roles.tf.example)             | One IAM OIDC provider for the issuer. Four roles for the plan and apply phases of `api-dev` and `api-prod`.                      | `aws_account_id`, `cloudflare_account_id`, `gateway_worker_id` |
| [Google Cloud](google-roles.tf.example) | One workload identity pool and provider for `api-prod`. Separate service accounts and impersonation bindings for plan and apply. | `google_project`, `cloudflare_account_id`, `gateway_worker_id` |

Copy the example to `main.tf` in its own root. Copy the corresponding [AWS](../bootstrap/modules/terroir-oidc-aws/) or [Google](../bootstrap/modules/terroir-oidc-gcp/) module under `modules/`, preserving its directory name. Copy the module's `.terraform.lock.hcl` to the root. Keep this state separate from the platform and application states. Supply the deployed gateway Worker ID and edit the organization, project and workspace names to match. Run `terraform init -lockfile=readonly`, then review `terraform plan`. The examples establish trust only. Assign resource permissions separately.

AWS accepts [one provider per issuer URL in each account](https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreateOpenIDConnectProvider.html). If one already exists, keep its Terraform owner. Extend that resource's client IDs and pass its ARN to each module. Preserve every existing audience still in use. The limit is 100 client IDs per issuer and 255 characters per ID. [Google Cloud](https://cloud.google.com/iam/docs/reference/rest/v1/projects.locations.workloadIdentityPools.providers#Oidc) allows 256 characters per audience.

After the reviewed IAM apply, inspect `terraform output -json api_prod_grants`. Copy [cloud-grant.tf.example](cloud-grant.tf.example) to `grants.tf` beside `workspaces.tf`. Replace the sample ARN with the approved plan role. The module uses the workspace and its project to build the audience. Add an `apply` entry only when approved.

In `workspaces.tf`, replace `gateway_grants = []` inside `locals`.

```hcl
gateway_grants = module.api_prod_grants.gateway_grants
```

For multiple grant modules, use `concat(module.api_dev_grants.gateway_grants, module.api_prod_grants.gateway_grants)`. Include only approved sources. Leave the list empty to grant no cloud access.

The generated [org.tf](../bootstrap/org.tf) passes that list to the [gateway module](../bootstrap/modules/terroir-cloud-grant-gateway/main.tf). The root publishes the desired software version in `terroir_version` and the validated grant list in `gateway_manifest`. The manifest's `version = 1` identifies its schema. Only the owner CLI deploys the Worker. Review each configured phase. Follow the [gateway deployment and verification steps](../bootstrap/README.md#deploy-a-release-or-gateway-change) before enabling any grant.

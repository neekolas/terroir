# 07 — Self-hosting and Terraform provider coverage

Use the [installation guide](../../apps/docs/src/content/docs/start/install.md) for commands. Changes must preserve the [implementation contracts](09-implementation-contracts.md) and [stock client behavior](12-terraform-client-contract.md).

## 1. Deployment responsibilities

| Owner | Resources and operations |
| --- | --- |
| [Installer](../../apps/cli/src/cli.ts) | Account discovery, storage, Access policies and applications, hostname, migrations, secrets bindings, Workers, runner and gateway. Use temporary deployment credentials and keep them outside Terraform. |
| Terroir | Initial organization, owner and reserved project and workspace. Restrict initial execution to the owner and the admitted bootstrap run. Publish encrypted state and recovery evidence before releasing the next writer. |
| [Generated root](../../tools/bootstrap/scaffold-template.ts) | Import the organization. Read the reserved workspace as a data source. Publish its ID and the gateway manifest. Pin Terraform 1.17.3, TFE 0.84.0 and REST API 2.0.1. |
| [Organization configuration](../../infra/examples/small-org.tf.example) | Declare projects, workspaces, teams, grants, variables, schedules and triggers. Add repository rules after the initial verification. |

The installer stores the 32-byte X-Wing seed and a distinct download link signing secret in Cloudflare Secrets Store. Permanent installs verify an independent seed copy through a [recovery vault or protected file](../../apps/docs/src/content/docs/reference/setup.md). The default `cloudflare-only` mode has no independent copy and cannot recover offline.

State and audit history remain indefinitely. Closed-run logs and plans expire after 30 days by default. Preserve active and recovery references. The default request limit is 95 MiB including encoding overhead.

## 2. Generated Terraform root

`init` reads the existing `workers.dev` subdomain for the selected account and generates the installation hostname. A custom `--hostname` keeps initialization offline. Both modes record a single hostname in the generated project. Keep `terroir.json`, `terroir.lock.json`, `AGENTS.md`, the provider lock, generated root and bundled modules in the protected repository. Only Terraform inputs go into the uploaded configuration. Keep operator resources in `workspaces.tf` or separate files.

`install` uses the selected account and hostname. After deployment, the verified owner admits the first remote plan. The resulting state is already in the target workspace. Use `apply` for later changes. Reconcile interruptions against the [installation state machine](10-state-machines.md#installation-and-upgrade). Never infer resource ownership from a name.

### 2.1 Compose resources by reference

The running service already has an organization. An [import block](https://developer.hashicorp.com/terraform/language/block/import) binds it to `tfe_organization.this` by name at the first organization apply. Its name and owner match the pinned installation inputs. The provider's defaults for password authentication, force deletion and speculative plan management do not represent controls on this service. The resource ignores those three fields and prevents destruction.

Add resources in individual `.tf` files alongside `org.tf` during [initialization](../../apps/docs/src/content/docs/start/organization.mdx). Give each workspace its own `tfe_workspace` and `tfe_workspace_settings` resources as in the [complete example](../../infra/examples/small-org.tf.example).

```hcl
resource "tfe_project" "network" {
  organization = tfe_organization.this.name
  name         = "network"
}

resource "tfe_workspace" "prod" {
  organization      = tfe_organization.this.name
  project_id        = tfe_project.network.id
  name              = "prod"
  working_directory = "environments/prod"
  terraform_version = "1.17.3"
}

resource "tfe_workspace_settings" "prod" {
  workspace_id              = tfe_workspace.prod.id
  execution_mode            = "remote"
  auto_apply                = false
  global_remote_state       = false
  project_remote_state      = false
  remote_state_consumer_ids = []
}

resource "tfe_team" "netops" {
  organization                  = tfe_organization.this.name
  name                          = "netops"
  allow_member_token_management = false
}

resource "tfe_team_access" "prod" {
  team_id      = tfe_team.netops.id
  workspace_id = tfe_workspace.prod.id
  access       = "admin"
}
```

The optional [workspace module](../../infra/bootstrap/modules/terroir-workspace/main.tf) derives organization and project ID from the project. It configures settings and optionally an assessment schedule in UTC. Use `tfe_team_project_access` for project grants, `tfe_run_trigger` for dependencies and ordinary provider resources for variable sets and memberships. Bind a signed Access group with `restapi_object` at `/api/v1/admin/team-bindings/{team_id}`. Never attach tenant variables to the platform.

### 2.2 GitHub trust on a workspace

Attach a [GitHub rule](../../infra/examples/github-rule.tf.example) alongside the workspace. The [trust module](../../infra/bootstrap/modules/terroir-github-oidc/main.tf) takes a `tfe_workspace` as `workspace` and a map called `rules`. It targets `/api/v1/admin/github-oidc-trust-rules` and derives each rule ID from the workspace ID and rule key. Two workspaces can use `main` independently. The module retains the raw rule keys, [converts](https://developer.hashicorp.com/terraform/language/functions/convert) the values to its typed map and rejects any dropped fields. The [administration API](../../apps/control-plane/src/identity/trust.ts) rejects unknown fields and a body ID that disagrees with the URL. Configure plan and apply eligibility separately. Check inherited project grants as well. No matching rule means no exchange.

The administrator decides who can run code with state and secrets. Follow the [Actions controls](../../actions/README.md). For bootstrap, configure the reserved `bootstrap_github` module after verifying self-management. Its queue-only grant permits a workflow on a protected main push to upload and queue a normal plan. The job ends after publishing the outcome and run link. Only an organization owner can approve the exact plan in Terroir. The bootstrap workspace disables speculative plans, automatic applies and destroy plans.

### 2.3 Credential lifetimes

From the first remote run, the runner injects a new management token into the ephemeral `management_token` provider input for each approved bootstrap phase. The plan can read. An owner-approved apply can make allowlisted changes. Token administration needs explicit authority. Ordinary run credentials never acquire this scope.

Only legacy roots retain a long-lived Cloudflare infrastructure token. The legacy template passes it to the bootstrap workspace using `tfe_variable.value_wo`. That write-only argument does not remove the original token resource from bootstrap state. Use the [operator procedure](../../infra/bootstrap/README.md#replace-an-infrastructure-token) to replace it.

## 3. Official `hashicorp/tfe` provider inventory

These are the supported resources. The [compatibility page](../../apps/docs/src/content/docs/reference/compatibility.md) records upstream results. When [testing a change](../../.agents/skills/run-upstream-suites/SKILL.md), exercise the resources with the pinned provider against a disposable organization. Include refresh, a clean second plan, import where supported and deletion. Adapt single-organization fixture provisioning only and report adapted cases separately.

### 3.1 Resources

| Resource | Behavior |
| --- | --- |
| `tfe_organization` | Import the installed organization by name, refresh and require a clean plan. Creation, renaming and deletion are unavailable. |
| `tfe_project` | Create, read, rename and delete. Keep the project ID stable on rename. Reject names that differ only by case from another project. |
| `tfe_workspace` | API and CLI creation, project assignment, tags, pinned Terraform version, working directory, speculation, automatic apply and destroy policy. Reject a native VCS binding. |
| `tfe_workspace_settings` | Remote or local execution, output sharing, consumer IDs and assessments. Bootstrap cannot publish outputs to other workspaces. |
| `tfe_variable` | Environment and Terraform categories, HCL, sensitive values and `value_wo`. Preserve existing secrets when an update omits the value. The provider omits an unchanged value when only `hcl` changes, so on a sensitive variable that change needs `-replace` or a new value. |
| `tfe_variable_set`, `tfe_project_variable_set`, `tfe_workspace_variable_set` | Global, project and workspace attachments. Check conflicts and priority sets against the [resolver](../../apps/control-plane/src/variables/resolve.ts). |
| `tfe_run_trigger` | Reject cycles. Fire once per edge and changed, committed upstream version. |
| `tfe_team`, `tfe_team_project_access`, `tfe_team_access` | Team lifecycle, project presets, workspace overrides and custom permissions. |
| `tfe_organization_membership` | Invite by email. Verify Access activation, removal and re-invitation with a fresh membership ID. |
| `tfe_team_organization_member`, `tfe_team_organization_members` | Manage one direct assignment or the full set of direct assignments. Choose one strategy per team. Group membership has a separate lifetime. |
| `tfe_team_token`, `tfe_organization_token` | Issue and revoke under an authorized owner or explicitly permitted bootstrap apply. Treat tokens in provider state as secrets. |
| `tfe_workspace_run` | Queue apply or destroy with a usable configuration. Distinguish an empty workspace from a failed or missing artifact. |

### 3.2 Data sources and ephemeral resources

The pinned provider registers data sources in [provider.go](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/provider.go) and [provider_next.go](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/provider_next.go).

| Source | Purpose |
| --- | --- |
| `data.tfe_organization` | Read the installed organization and its default project ID. |
| `data.tfe_project` | Resolve one complete project name case-insensitively. Return the stored spelling, ID, effective tags and visible workspace sets. |
| `data.tfe_projects` | List visible projects through every page. |
| `data.tfe_workspace`, `data.tfe_workspace_ids` | Resolve one workspace or map names to IDs by name patterns or `tag_filters`. Avoid pairing the independent workspace name and ID sets on `data.tfe_project` by position. |
| `data.tfe_variables`, `data.tfe_variable_set` | Inspect variable metadata and non-sensitive values, or look up an existing set. |
| `data.tfe_team`, `data.tfe_teams` | Look up teams for grants. |
| `data.tfe_organization_membership`, `data.tfe_organization_members` | Look up one membership or list active and invited members separately. |
| `data.tfe_outputs`, `ephemeral.tfe_outputs` | Read outputs from an approved producer. See the [sharing boundary](#42-sharing-between-workspaces). |
| `data.tfe_slug` | Local provider helper for packaging configuration. It provides no evidence of server compatibility. |

The [project data source](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/data_source_project.go#L172-L206) sends `filter[names]` before comparing results. The directory enforces the same case-insensitive uniqueness on writes. The CLI compares returned project spelling exactly. Use the stored project name for `cloud {}` and audience configuration. Workspace names and tag keys retain their case.

### 3.3 Exclusions

- The installation has one organization. There is no multi-organization CRUD, organization sharing or administration of separate tenants. Use Cloudflare Access for login.
- `tfe_oauth_client`, `data.tfe_oauth_client`, native `vcs_repo` and GitHub App webhooks are unsupported. GitHub Actions uses inbound OIDC.
- Private registries, no-code modules, agent pools, policy sets, run tasks, Stacks, Explorer, test variables, `tfe_notification_configuration` and `tfe_audit_trail_token` are unsupported.
- HCP-specific key and workload identity resources do not configure this installation. The private gateway supports AWS and GCP. Other exchanges and automated encryption key rotation are unsupported. The [product requirements](../product/prd-1.0.md#2-scope) list planned later work.

### 3.4 Cloud identity

Create trust in a **separate, trusted IAM root** using the [AWS](../../infra/bootstrap/modules/terroir-oidc-aws/main.tf) or [GCP](../../infra/bootstrap/modules/terroir-oidc-gcp/main.tf) module. The [AWS root](../../infra/examples/aws-roles.tf.example) shares a provider across two workspaces. The [Google root](../../infra/examples/google-roles.tf.example) uses one pool per workspace. Each workspace has separate plan and apply identities. Use the deployed gateway Worker ID, exact names and a unique prefix. Maintain a single AWS provider per issuer. Attach least-privilege permissions separately.

1. Copy the approved phases from each `grants` output into a [workspace grant module](../../infra/examples/cloud-grant.tf.example). Combine AWS and GCP under each phase when needed. Omit a phase to deny access. Set `local.gateway_grants` in `workspaces.tf` from the [workspace outputs](../../infra/examples/README.md#grant-access-to-a-cloud-provider).
2. Inspect `gateway_manifest`. Audiences bind the organization, project, workspace and phase. Spaces in project names become dots in the audience only. Workspace environment variables such as `TFC_AWS_PLAN_ROLE_ARN` cannot select a gateway destination.
3. Drain, revoke existing grants and [deploy the gateway](../../apps/docs/src/content/docs/operations/upgrade.md) separately. Verify the digest and complete a live exchange for each grant before enabling it. Repeat after a move or rename that changes identity. A Terraform apply alone cannot update the deployed bindings.

The gateway exchanges Cloudflare's managed token. The runner receives short-lived provider credentials and a local refresh endpoint. Verify refresh with the stock providers before claiming live compatibility.

## 4. Governance

### 4.1 Terraform and dashboard ownership

Use Terraform for projects, workspaces, teams, grants and OIDC configuration. Use the dashboard for plan review, approvals and run history. Cloudflare Access authenticates dashboard sessions. The bootstrap runner receives a separate management credential bound to the live run, phase and receipt. Plan credentials are read-only. Apply credentials expire and are revoked at phase end.

A successful configuration write with a bootstrap or API token marks the resource as managed. The dashboard displays **Managed by Terraform** and disables edit and delete controls. The server rejects dashboard changes even from an owner. Existing RBAC still applies to API clients and run actions. A read, including a provider refresh or import, cannot establish ownership. Removing a state entry cannot release an API claim. See [ownership examples](../../apps/docs/src/content/docs/workspaces/access.md).

The public `/api/v2` team relationships and membership counts cover **direct assignments**. Terraform can manage those assignments even on a team linked to Access groups. Each relationship write accepts up to 1,000 IDs within a 64 KiB request body.

The browser shows effective membership and labels its source. Removing a direct assignment leaves any inherited access in place. Change the group or its mapping to revoke inherited access. Check both sources when investigating permissions.

### 4.2 Sharing between workspaces

The optional [workspace module](../../infra/bootstrap/modules/terroir-workspace/main.tf) pins both broad sharing flags to false. Set `remote_state_consumer_ids` on the producer to the [complete set of consumer IDs](../../infra/examples/README.md#share-outputs-by-reference). The default is empty. The provider reconciles this set on apply, including grants made outside Terraform.

A consumer grant covers **all producer outputs, including sensitive values**. It confers no state download permission. A regular `tfe_outputs` data source can store sensitive values in consumer state. Use the ephemeral variant only where Terraform permits ephemeral values. Authorize each access against the current grant.

The reserved `platform-bootstrap` workspace cannot be a sharing producer. Pass non-secret IDs directly to trusted configurations. For reusable metadata, publish only approved values from a separate ordinary workspace and grant its consumers explicitly.

## 5. Installation, upgrade and recovery

Follow the [installer transitions](10-state-machines.md#installation-and-upgrade). Check the published head, recovery marker and zero-change second run. Only [legacy installations](../../infra/bootstrap/README.md#installer-transitions) migrate local state. Preserve their private receipts, signing pins, escrow and original upgrade procedure.

Before an upgrade, [drain active writers](../../apps/control-plane/MAINTENANCE.md). For lockout, follow the [offline recovery runbook](../../apps/docs/src/content/docs/operations/backup.md). Preserve the immutable source and reconcile the destination under a lock. If an interrupted apply might have changed infrastructure, preserve the evidence and require the [warned retry decision](09-implementation-contracts.md#state-and-runner-safety).

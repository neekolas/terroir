# 07 — Self-hosting and Terraform provider coverage

Use the [installation guide](../../infra/bootstrap/README.md) for commands and recovery. This chapter explains what the generated root manages and which parts of `hashicorp/tfe` belong in the v1 acceptance suite. The [implementation contracts](09-implementation-contracts.md) and [stock client behavior](../research/terraform-client-contract.md) govern v1.

## 1. Deployment responsibilities

| Owner | Resources and operations |
| --- | --- |
| [Infrastructure root](../../infra/bootstrap/main.tf) | A single organization, its hostname and owner, Access policy, storage and an infrastructure token. The root pins Terraform 1.17.3, Cloudflare 5.30.0, TFE 0.84.0 and REST API 2.0.1. |
| [Cloudflare module](../../infra/bootstrap/modules/terroir-cloudflare/main.tf) | D1 directory, R2 buckets for state, artifacts and audit, Secrets Store and [Access applications](../../infra/bootstrap/modules/terroir-cloudflare/access.tf). The [custom domain](../../infra/bootstrap/domain.tf) attaches after the Worker is ready. |
| [Installer](../../tools/bootstrap/index.ts) | Generate the root and private receipts. Seed the encryption key, run schema migrations, deploy Workers and the runner, check the public routes, revoke temporary access and verify migration. |
| [Organization and bootstrap resources](../../infra/bootstrap/org.tf) | Import the installed organization. Keep the reserved project, workspace settings and write-only variable separate. Publish the bootstrap workspace ID and gateway manifest. |
| [Tenant resources](../../infra/examples/small-org.tf.example) | Declare projects and teams with the TFE provider. Attach grants, variables and triggers by ID. Each workspace can define its own trust and drift checks. |
| [Release root](../../infra/bootstrap/release/) | Optional separate Worker deploy token. Keep this state and credential outside the bootstrap workspace. Drain before changing Workers or the runner. |

The installer sends the escrowed 32-byte X-Wing seed directly to Secrets Store. Keep it out of Git and Terraform state. The Cloudflare **infrastructure token is in bootstrap state**. Anyone who controls merged bootstrap plan code can read it before an owner approves the apply. Restrict merges, providers, workflows and state readers accordingly.

State and audit history remain indefinitely. Closed-run logs and plans expire after 30 days by default. Preserve active and recovery references even after that deadline. The request limit defaults to 95 MiB including encoding overhead. Raise it only after verifying every hop.

## 2. Generated Terraform root

Run `npx @terroir-infra/cli@0.0.1 init <directory>` with a verified release. The generated root contains the [installation inputs](../../infra/bootstrap/installation.auto.tfvars.example) and local modules. Keep the private sibling directory separate. The installer adds the domain and organization configuration in stages, then switches to the cloud backend during cutover.

The first infrastructure apply pins the [installation identity](../../infra/bootstrap/README.md#choose-the-installation-identity) in Terraform's built-in `terraform_data` resource. Its replacement triggers feed the Cloudflare module, so an owner change would require destroying a protected resource before Access can change. The guard migrates with the state. The installer also checks the five Worker settings against the seed during the domain and organization plans. After cutover, an approved apply may update these settings and a release activates them.

These checks guard against operator error. A privileged author can remove the guard or use the infrastructure token directly. Keep configuration and state changes under review. The Worker recognizes one owner email. [Ownership handoff](../../infra/bootstrap/README.md#hand-over-ownership) requires proving the destination before retiring the source.

### 2.1 Compose resources by reference

The running service already has an organization. An [import block](https://developer.hashicorp.com/terraform/language/block/import) binds it to `tfe_organization.this` by name at the first organization apply. Its name and owner match the pinned installation inputs. The provider's defaults for password authentication, force deletion and speculative plan management do not represent controls on this service. The resource ignores those three fields and prevents destruction.

Add resources in individual `.tf` files alongside `org.tf` at the [organization step](../../infra/bootstrap/README.md#provision-the-service). Give each workspace its own `tfe_workspace` and `tfe_workspace_settings` resources as in the [complete example](../../infra/examples/small-org.tf.example).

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

The day-zero bearer expires after two hours and is revoked after initial setup. After cutover, the runner injects a new management token into the ephemeral `management_token` provider input for each approved bootstrap phase. The plan can read. An owner-approved apply can make allowlisted changes. Token administration needs explicit authority. Ordinary run credentials never acquire this scope.

The long-lived Cloudflare infrastructure token is a separate credential. The template passes it to the bootstrap workspace using `tfe_variable.value_wo`. That write-only argument does not remove the original token resource from bootstrap state. Use the [operator procedure](../../infra/bootstrap/README.md#replace-an-infrastructure-token) to replace it.

## 3. Official `hashicorp/tfe` provider inventory

The [verification plan](../sprint/testing.md) uses these v1 targets. The milestone report records which options and upstream cases passed. Test the resources with the pinned provider against a disposable organization. Include refresh, a clean second plan, import where supported and deletion. Adapt single-organization fixture provisioning only and report adapted cases separately.

### 3.1 Resource targets

| Resource | Behavior to verify |
| --- | --- |
| `tfe_organization` | Import the installed organization by name, refresh and require a clean plan. Creation, renaming and deletion are unavailable. |
| `tfe_project` | Create, read, rename and delete. Keep the project ID stable on rename. Reject names that differ only by case from another project. |
| `tfe_workspace` | API and CLI creation, project assignment, tags, pinned Terraform version, working directory, speculation, automatic apply and destroy policy. Reject a native VCS binding. |
| `tfe_workspace_settings` | Remote or local execution, output sharing, consumer IDs and assessments. Bootstrap cannot publish outputs to other workspaces. |
| `tfe_variable` | Environment and Terraform categories, HCL, sensitive values and `value_wo`. Preserve existing secrets when an update omits the value. |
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

- The installation has one organization. Exclude multi-organization CRUD, organization sharing and administration of separate tenants. Use Cloudflare Access for login.
- Exclude `tfe_oauth_client`, `data.tfe_oauth_client`, native `vcs_repo` and GitHub App webhooks. GitHub Actions uses inbound OIDC.
- Private registries, no-code modules, agent pools, policy sets, run tasks, Stacks, Explorer, test variables, `tfe_notification_configuration` and `tfe_audit_trail_token` are outside v1.
- HCP-specific key and workload identity resources do not configure this installation. The private gateway supports AWS and GCP. Other exchanges and automated encryption key rotation are deferred.

### 3.4 Cloud identity

Create trust in a **separate, trusted IAM root** using the [AWS](../../infra/bootstrap/modules/terroir-oidc-aws/main.tf) or [GCP](../../infra/bootstrap/modules/terroir-oidc-gcp/main.tf) module. The [AWS root](../../infra/examples/aws-roles.tf.example) shares a provider across two workspaces. The [Google root](../../infra/examples/google-roles.tf.example) uses one pool per workspace. Each workspace has separate plan and apply identities. Use the deployed gateway Worker ID, exact names and a unique prefix. Maintain a single AWS provider per issuer. Attach least-privilege permissions separately.

1. Copy the approved phases from each `grants` output into a [workspace grant module](../../infra/examples/cloud-grant.tf.example). Combine AWS and GCP under each phase when needed. Omit a phase to deny access. Set `local.gateway_grants` in `workspaces.tf` from the [workspace outputs](../../infra/examples/README.md#grant-access-to-a-cloud-provider).
2. Inspect `gateway_manifest`. Audiences bind the organization, project, workspace and phase. Spaces in project names become dots in the audience only. Workspace environment variables such as `TFC_AWS_PLAN_ROLE_ARN` cannot select a gateway destination.
3. Drain, revoke existing grants and [deploy the gateway](../../infra/bootstrap/README.md#deploy-a-release-or-gateway-change) separately. Verify the digest and complete a live exchange for each grant before enabling it. Repeat after a move or rename that changes identity. A Terraform apply alone cannot update the deployed bindings.

The gateway exchanges Cloudflare's managed token. The runner receives short-lived provider credentials and a local refresh endpoint. Verify refresh with the stock providers before claiming live compatibility.

## 4. Governance

### 4.1 Explicit Project & Workspace Management Policy

An authorized administrator can use Terraform, the Web UI or the API. Keep one source of truth for each resource. Reconcile manual edits to Terraform-managed settings before the next apply.

The public `/api/v2` team relationships and membership counts cover **direct assignments**. Terraform can manage those assignments even on a team linked to Access groups. Each relationship write accepts up to 1,000 IDs within a 64 KiB request body.

The browser shows effective membership and labels its source. Removing a direct assignment leaves any inherited access in place. Change the group or its mapping to revoke inherited access. Check both sources when investigating permissions.

### 4.2 Sharing between workspaces

The optional [workspace module](../../infra/bootstrap/modules/terroir-workspace/main.tf) pins both broad sharing flags to false. Set `remote_state_consumer_ids` on the producer to the [complete set of consumer IDs](../../infra/examples/README.md#share-outputs-by-reference). The default is empty. The provider reconciles this set on apply, including grants made outside Terraform.

A consumer grant covers **all producer outputs, including sensitive values**. It confers no state download permission. A regular `tfe_outputs` data source can store sensitive values in consumer state. Use the ephemeral variant only where Terraform permits ephemeral values. Authorize each access against the current grant.

The reserved `platform-bootstrap` workspace cannot be a sharing producer. Pass non-secret IDs directly to trusted configurations. For reusable metadata, publish only approved values from a separate ordinary workspace and grant its consumers explicitly.

## 5. Installation, upgrade and recovery

Follow the [installer transitions](../../infra/bootstrap/README.md#installer-transitions). Start with local state, escrow the seed, deploy and probe, then configure the organization. Cut over once to an empty destination. Keep the protected backup until the remote head, authenticated recovery marker, offline recovery and a zero-change normal plan are verified.

Before an upgrade, [drain active writers](../../apps/control-plane/MAINTENANCE.md). For lockout, follow the [offline recovery runbook](../../infra/bootstrap/README.md#lockout). Preserve the immutable source and reconcile the destination under a lock. If an interrupted apply might have changed infrastructure, preserve the evidence and require the [warned retry decision](09-implementation-contracts.md#state-and-runner-safety-r01r12-r25r26-r29).

# 07 — Bootstrap, Self-Hosting Terraform Module & `hashicorp/tfe` Coverage

*Last Updated: December 16, 2026*  
*Companion docs: [Architecture Overview](./README.md) · [01 Monorepo & `cloudflare.config.ts`](./01-monorepo-and-boundaries.md) · [02 Actor State & Hybrid PQ Crypto](./02-actor-state-and-crypto.md) · [05 Auth, RBAC & OIDC](./05-auth-rbac-and-oidc.md) · [06 Frontend Sync & Testing](./06-frontend-sync-bootstrap-and-testing.md)*

---

## 1. How Much Can the Standard `cloudflare` Terraform Provider v5 Handle?

The **Cloudflare Terraform Provider v5** (`cloudflare/cloudflare ~> 5.x`, generated directly from Cloudflare's OpenAPI specs) covers **~85% of the stateful Cloudflare infrastructure** required to run `tfclone`, while **`cf` CLI (`cf deploy` / `cf secrets-store` / `cf d1 migrations`)** handles the remaining **~15%** where code bundling, Docker Container builds, and out-of-state root-key hygiene belong.

### 1.1 Capability & Responsibility Matrix

| Bootstrap Concern | Standard `cloudflare` Provider v5? | Recommended Owner | Why |
| --- | --- | --- | --- |
| **D1 Database (`read_replication`)** | **Yes** (`cloudflare_d1_database` with native `read_replication = { mode = "auto" }`) | **Terraform (`cloudflare`)** | Declarative provisioning, primary location hint, `prevent_destroy = true`. |
| **R2 Buckets (`STATE`, `ARTIFACTS`, `AUDIT`)** | **Yes** (`cloudflare_r2_bucket`, `cloudflare_r2_bucket_lifecycle`) | **Terraform (`cloudflare`)** | Declarative bucket creation, retention TTLs (`logs/` 90d, `plans/` 30d, `states/` never expire), `prevent_destroy = true`. *(R2 Bucket WORM Locks on `AUDIT_BUCKET` use provider sub-resource where supported or a one-time `cf r2 bucket lock` step.)* |
| **Cloudflare Access SSO & Path Bypass** | **Yes** (`cloudflare_zero_trust_access_policy`, `cloudflare_zero_trust_access_application`, `cloudflare_zero_trust_access_group`) | **Terraform (`cloudflare`)** | Reusable Allow policy + Main UI App (`/*`, `/oauth/authorize`) + Path Bypass Apps (`/.well-known/*`, `/oauth/token`, `/api/v2/*`, `/webhooks/github`). Version-controlled so Access lockouts are reviewable in PRs. |
| **DNS & Custom Domain** | **Yes** (`cloudflare_dns_record`, `cloudflare_workers_custom_domain`) | **Terraform (`cloudflare`)** | Maps `tf.<domain>` cleanly to the Control Plane Worker. |
| **Scoped Account API Tokens** | **Yes** (`cloudflare_account_token`) | **Terraform (`cloudflare`)** | Creates non-user-owned, least-privilege tokens for future `platform-bootstrap` applies and CI `cf deploy` runs—survives employee offboarding and supports scheduled rotation. |
| **Secrets Store Vault & Slot Metadata** | **Yes** (`cloudflare_secrets_store`, `cloudflare_secrets_store_secret`) | **Hybrid: Vault via Terraform; Root Seed Value via `cf secrets-store` (or Write-Only `*_wo`)** | **Critical Secret-Hygiene Rule:** Never write the plaintext `PQ_KEK_PRIV_V1` X-Wing master seed into `terraform.tfstate`! Create the Secrets Store vault in Terraform, and populate the 32-byte X-Wing seed out-of-band via `cf secrets-store` during `bootstrap init` (or via a write-only `value_wo` attribute if supported by the exact provider patch) so the state file never contains its own decryption key. |
| **Worker Code + Static Assets + 8 SQLite DO Migrations + 3 v1.0 Workflows + Single Lean `tf-runner` `linux/amd64` Container Image** | Partial (`cloudflare_worker` / `cloudflare_worker_version` exist, but do **not** build/push Dockerfiles, bundle TanStack Start assets, or consume `cloudflare.config.ts`) | **`cf deploy`** | `cloudflare.config.ts` (`defineConfig`, `defineContainer`, `ctx.exports`, `--durable-objects-code-update-mode=deferred`, `--containers-rollout=gradual`) is the authoritative deploy engine for code & the single lean `tf-runner` image. (Workspaces upgrading Terraform `>1.17` versions never require container rebuilds or `cf deploy`, because `tf-runner` downloads and SHA-256/signature-verifies the pinned Terraform binary on startup.) |
| **D1 SQL Schema Migrations** | No | **`cf d1 migrations apply`** (invoked during `bootstrap` & CI release pipeline) | Keeps SQL schema evolution transactional and versioned alongside Worker releases. |

### 1.2 Key Architectural Takeaway
**Separate Infrastructure & Org Config (Terraform) from Application Code & Container Releases (`cf deploy`):**
- **Terraform** is the single source of truth for **stateful Cloudflare resources, Zero Trust Access policies, scoped API tokens, Projects, Teams, RBAC, Variable Sets, OIDC templates, GitHub repo bindings, and Workspaces**.
- **`cf deploy`** ships immutable Worker + Static Assets + single lean `tf-runner` (`linux/amd64`) Container releases from `cloudflare.config.ts` (new Terraform `>1.17` releases require zero container rebuilds or `cf deploy` because `tf-runner` installs and verifies the pinned binary on startup).

---

## 2. Generated Inline Terraform Module Architecture

Rather than forcing organizations to depend on an opaque remote Terraform Registry module before they trust the platform, `pnpm tfclone bootstrap init` generates a clean, self-contained **bootstrap repository** with our opinionated modules **inlined directly under `modules/`** for maximum inspectability and agility:

```text
my-org-tf-platform/                       # Organization's own GitHub repo
├── backend.tf                            # Phase 1: local {} -> Phase 2: cloud { hostname = "tf.acme.internal" }
├── providers.tf                          # cloudflare (~> 5.x), tfe (~> 0.65+), tfclone-admin helper
├── main.tf                               # ~80 lines of clean, opinionated org config (the only file users edit!)
├── variables.tf                          # Non-secret inputs + ephemeral sensitive bootstrap inputs
├── outputs.tf                            # Service URL, R2 bucket names, Access AUD, break-glass metadata
├── terraform.tfvars                      # Committed non-secret org config
└── modules/                              # Inlined & owned by the org (upgradeable via `tfclone bootstrap sync`)
    ├── tfclone-cloudflare/               # Layer 1: Cloudflare infra, Access, R2, D1, Secrets Store vault, Account Tokens
    │   ├── d1.tf
    │   ├── r2.tf
    │   ├── access.tf
    │   ├── dns.tf
    │   ├── tokens.tf                     # Scoped cloudflare_account_token resources + rotation
    │   └── outputs.tf
    ├── tfclone-org/                      # Layer 2: Self-managed tfclone platform configuration
    │   ├── projects.tf                   # tfe_project
    │   ├── teams_rbac.tf                 # tfe_team, tfe_team_project_access, tfe_team_access + Access Group bindings
    │   ├── variable_sets.tf              # tfe_variable_set, tfe_project_variable_set, tfe_workspace_variable_set
    │   ├── workspaces.tf                 # tfe_workspace, tfe_workspace_settings, tfe_run_trigger + bootstrap workspace
    │   ├── oidc_and_schedules.tf         # TFC OIDC env vars + tfclone admin API (custom OIDC templates, cron drift)
    │   └── github.tf                     # GitHub repo webhook bindings & PR/merge auto-apply policies
    ├── tfclone-oidc-aws/                 # Layer 3 (Optional): AWS OIDC provider + per-workspace plan/apply IAM roles
    └── tfclone-oidc-gcp/                 # Layer 3 (Optional): GCP WIF pool/provider + per-workspace plan/apply SAs
```

### 2.1 What the Organization Actually Writes (`main.tf`)

This is the complete, opinionated experience offered to platform teams:

```hcl
module "cloudflare_infra" {
  source = "./modules/tfclone-cloudflare"

  account_id        = var.cloudflare_account_id
  zone_id           = var.cloudflare_zone_id
  hostname          = "tf.acme.internal"
  org_name          = "acme"
  primary_region    = "wnam" # D1 primary hint; global read replication = "auto"

  # Cloudflare Access SSO configuration (sole Web UI + `terraform login` IdP)
  access = {
    team_domain          = "acme.cloudflareaccess.com"
    idp_id               = var.cloudflare_access_idp_id
    allowed_email_domain = "acme.internal"
    require_mfa          = true
    owner_groups         = ["cf-access:platform-owners"]
  }

  # Retention policies for unbounded R2 buckets
  r2_retention = {
    audit_days     = 365
    logs_days      = 90
    artifacts_days = 30
  }

  # Provision least-privilege account tokens for autonomous day-2 Terraform & CI deploys
  tokens = {
    enable_bootstrap_infra_token = true  # Stored encrypted on `platform-bootstrap` workspace
    enable_ci_deploy_token       = true  # Output for GitHub Actions `cf deploy` upgrades
    rotation_days                = 90
  }
}

module "tfclone_org" {
  source = "./modules/tfclone-org"

  # Activated in Step 2 of Phase 1 once `cf deploy` brings https://tf.acme.internal online
  enabled      = var.control_plane_online
  organization = "acme"
  hostname     = module.cloudflare_infra.hostname

  # Self-hosting bootstrap workspace (automatically receives the scoped Cloudflare API token!)
  bootstrap_workspace = {
    project         = "platform-bootstrap"
    name            = "platform-bootstrap"
    vcs_repo        = "acme/tf-platform"
    branch          = "main"
    auto_apply      = false # Require human approval for changes to the platform itself
    terraform_ver   = "1.17.2"
    cf_api_token    = module.cloudflare_infra.bootstrap_infra_token # Stored write-only Hybrid-PQ encrypted!
  }

  projects = {
    platform-bootstrap = { description = "Self-hosted tfclone control plane & org governance" }
    core-networking    = { description = "VPCs, Transit Gateways, DNS, Zero Trust" }
    data-platform      = { description = "Analytics pipelines, R2 catalogs, warehouses" }
    product-api        = { description = "Application workloads & Workers" }
  }

  # Teams mapped directly to Cloudflare Access IdP groups (no static employee lists in git!)
  teams = {
    platform-owners = {
      access_groups = ["cf-access:platform-owners"]
      org_role      = "owner"
    }
    netops = {
      access_groups = ["cf-access:netops"]
      project_access = {
        core-networking = { preset = "admin" }
        product-api     = { preset = "read" }
      }
    }
    app-engineers = {
      access_groups = ["cf-access:app-engineers"]
      project_access = {
        product-api = {
          # Custom granular permissions matching our 3-tier RBAC flags
          runs          = "apply"
          variables     = "write"
          state         = "read"
          lock_unlock   = true
          rollback      = false
        }
      }
    }
  }

  # Extensible OIDC Workload Identity templates for Terraform runs
  oidc_providers = {
    aws-prod = {
      type     = "aws"
      audience = "aws.workload.identity"
      role_arn = "arn:aws:iam::123456789012:role/tfclone-prod-deploy"
      projects = ["core-networking", "product-api"]
    }
    gcp-data = {
      type                       = "gcp"
      audience                   = "//iam.googleapis.com/projects/999/locations/global/workloadIdentityPools/tfclone/providers/acme"
      service_account_email      = "tfclone-data@acme-data.iam.gserviceaccount.com"
      projects                   = ["data-platform"]
    }
    anthropic-ops = {
      type       = "anthropic" # Custom OIDC provider template
      tag_suffix = "ANTHROPIC" # Exposes TFC_WORKLOAD_IDENTITY_TOKEN_ANTHROPIC
      audience   = "https://api.anthropic.com/oidc"
      ttl_secs   = 1800
      projects   = ["product-api"]
    }
  }

  # Optional: small orgs define workspaces here; larger orgs delegate to per-project Workspace Factory workspaces
  workspaces = {
    "core-networking/prod-us-east-1" = {
      project            = "core-networking"
      terraform_version  = "1.17.2"
      execution_mode     = "remote"
      vcs_repo           = "acme/infra-network"
      branch             = "main"
      working_directory  = "envs/prod-us-east-1"
      auto_apply         = false
      drift_schedule     = { cron = "0 */6 * * *", auto_pause_after_failures = 5 }
      run_triggers_from  = ["platform-bootstrap/platform-bootstrap"]
    }
  }
}
```

### 2.2 How the Module Delivers Under the Hood

1. **`modules/tfclone-cloudflare/` (Pure `cloudflare` Provider v5):**
   - Creates `cloudflare_d1_database` (`read_replication = { mode = "auto" }`), three `cloudflare_r2_bucket`s (`STATE`, `ARTIFACTS`, `AUDIT`) + `cloudflare_r2_bucket_lifecycle`, `cloudflare_secrets_store` vault, reusable `cloudflare_zero_trust_access_policy` (IdP + MFA), main + 4 path-scoped Bypass `cloudflare_zero_trust_access_application`s, and `cloudflare_workers_custom_domain` / `cloudflare_dns_record`.
   - Creates the two scoped **`cloudflare_account_token`** resources described in Section 2.3 below.
   - Emits a generated `cloudflare.bootstrap.json` / `.env.bootstrap` output artifact containing exact IDs (`d1_database_id`, `secrets_store_id`, `access_aud`, `r2_bucket_names`) consumed automatically by `cf deploy`.

2. **`modules/tfclone-org/` (Official `hashicorp/tfe` Provider + Thin Admin Extension):**
   - **~90% standard `hashicorp/tfe` resources:** Every Project (`tfe_project`), Team (`tfe_team`), Team Project/Workspace Access (`tfe_team_project_access`, `tfe_team_access`), Workspace (`tfe_workspace`, `tfe_workspace_settings`), Variable Set (`tfe_variable_set`, `tfe_*_variable_set`), Variable (`tfe_variable`), Run Trigger (`tfe_run_trigger`), and VCS OAuth Client (`tfe_oauth_client`) is provisioned using **100% unmodified official `hashicorp/tfe` resources** hitting our `/api/v2/*` TFC API!
   - **~10% `tfclone`-specific configuration** (features that do not exist in HashiCorp's `tfe` provider: Cloudflare Access Group -> Team mappings, non-AWS/GCP custom OIDC claim templates like Anthropic/OpenAI, and per-workspace cron drift schedules):
     - Exposed on our control plane as clean, idempotent, declarative `PUT /api/v1/admin/...` endpoints (protected by Owner-scoped Bearer token).
     - Driven cleanly inside `modules/tfclone-org/oidc_and_schedules.tf` using Terraform's built-in `terracurl` / `restapi` (or an optional tiny dedicated `terraform-provider-tfclone` Go plugin post-1.0) so **zero custom Terraform provider binaries are required to launch v1.0** while keeping 100% declarative drift-checked state!
     - *Bonus:* Standard AWS (`TFC_AWS_PROVIDER_AUTH = "true"`, `TFC_AWS_RUN_ROLE_ARN`) and GCP (`TFC_GCP_PROVIDER_AUTH = "true"`, `TFC_GCP_WORKLOAD_PROVIDER_NAME`) OIDC configurations ALSO work using **100% stock `tfe_variable` / `tfe_variable_set`**, matching HCP Terraform's exact convention.

### 2.3 Cloudflare API Tokens for Future Deploys & Self-Management

**Yes — creating narrowly scoped, account-owned Cloudflare API tokens inside the bootstrap module is strongly recommended** (Cloudflare's API does not currently accept external OIDC federation for control-plane management, and using a human engineer's `cf` CLI user token breaks when that engineer leaves or rotates MFA).

We deliberately split into **two least-privilege `cloudflare_account_token`s** to isolate blast radius:

| Token Resource | Permissions Granted | Where It Is Stored | Used For |
| --- | --- | --- | --- |
| **`cloudflare_account_token.bootstrap_infra`** | D1 Edit, R2 Storage Edit (metadata/buckets), Zero Trust Access Apps & Policies Edit, DNS Edit, Account API Tokens Edit, Secrets Store Metadata Read | Automatically written by `modules/tfclone-org` as a **sensitive `env` variable (`CLOUDFLARE_API_TOKEN`)** on the `platform-bootstrap` workspace (Hybrid-PQ `X-Wing` encrypted inside `WorkspaceDO`, never readable back!) | Future PR speculative plans and approved applies on `platform-bootstrap` managing Cloudflare infra, Access policies, DNS, R2, and D1 autonomously. |
| **`cloudflare_account_token.ci_deploy`** *(optional)* | Workers Scripts Edit, Cloudflare Containers Edit, D1 Migrations Edit, Secrets Store Binding Read | Output (marked `sensitive = true`) for storage in GitHub Actions Secrets on the `tfclone` release workflow | Running `cf deploy --durable-objects-code-update-mode=deferred` and `cf d1 migrations apply` whenever upgrading the `tfclone` Worker + Container images. |

**Security & Rotation Controls:**
- Both tokens are **Account-owned** (`cloudflare_account_token`), never tied to an individual employee account.
- **No R2 object data read permission** is needed on `ci_deploy`, and `bootstrap_infra` **never has access to Secrets Store secret plaintext values** (only metadata/bindings).
- **Automated Rolling Rotation:** Pair `cloudflare_account_token` with `time_rotating` (`rotation_days = 90`) and `create_before_destroy = true` so `platform-bootstrap` rotates its own Cloudflare API token smoothly with zero downtime!
- **Why keep `cf deploy` separate from `terraform apply`?** Putting `cf deploy` inside a `terraform_data` provisioner ties every simple Team/RBAC/Workspace PR to a slow Docker build & Worker rollout. Keeping `cf deploy` triggered by app version releases (GitHub Actions using `ci_deploy`) means `platform-bootstrap` Terraform runs finish in **seconds** while Worker/Container upgrades remain clean, gated code deployments.

---

## 3. Official `hashicorp/tfe` Provider Support Matrix

Because `tfclone` implements the native `/api/v2/*` JSON:API contract verified against upstream `hashicorp/terraform-provider-tfe`'s `TestAccTFE*` acceptance suite ([integration-test-suites.md](../other-implementations/integration-test-suites.md)), organizations can use the unmodified **`hashicorp/tfe`** provider to manage `tfclone`.

### 3.1 Supported in v1.0 (Full CRUD + `TestAccTFE*` Verified)

| `hashicorp/tfe` Resource / Data Source | Backing `tfclone` Actor / Store | Notes |
| --- | --- | --- |
| `tfe_project`, `data.tfe_project`, `data.tfe_projects` | `ProjectDO` + D1 directory | Full CRUD, project descriptions, workspace grouping. |
| `tfe_workspace`, `data.tfe_workspace`, `data.tfe_workspace_ids` | `WorkspaceDO` + D1 directory | Name, project, tags, Terraform version (`>1.17`), working dir, trigger prefixes, auto-apply, speculative plans, allow-destroy, VCS repo binding, remote state sharing. |
| `tfe_workspace_settings` | `WorkspaceDO` | `execution_mode` (`remote` \| `local`), `global_remote_state`, `remote_state_consumer_ids`, `assessments_enabled` (drift). |
| `tfe_variable`, `data.tfe_variables` | `WorkspaceDO` / `VariableSetDO` | `terraform` & `env` categories, HCL, write-only `sensitive` (Hybrid-PQ `X-Wing` encrypted). Supports Terraform `1.11+` `value_wo` write-only arg! |
| `tfe_variable_set`, `data.tfe_variable_set` | `VariableSetDO` + D1 directory | Global, project-scoped, and workspace-scoped reusable variable collections. |
| `tfe_project_variable_set`, `tfe_workspace_variable_set` | `VariableSetDO` + `ProjectDO` / `WorkspaceDO` | Deterministic precedence (`Global < Project < Workspace Set < Workspace`). |
| `tfe_run_trigger` | `WorkspaceDO` (source/target edges) | DAG cycle validation + state-delta firing guard. |
| `tfe_team`, `data.tfe_team`, `data.tfe_teams` | D1 `teams` | Team definitions; paired with Cloudflare Access group mappings. |
| `tfe_team_project_access` | `ProjectDO` + D1 RBAC cache | Predefined presets (`read`, `write`, `maintain`, `admin`) + granular custom permissions. |
| `tfe_team_access` | `WorkspaceDO` | Per-workspace team permission overrides. |
| `tfe_team_organization_member`, `tfe_team_organization_members` | D1 `team_memberships` | Supported for explicit/service memberships (though IdP-synced Cloudflare Access groups are preferred for humans). |
| `tfe_team_token`, `tfe_organization_token` | D1 `api_tokens` (SHA-256 hash) | Scoped CI/automation tokens with expiry & rotation. |
| `tfe_oauth_client`, `data.tfe_oauth_client` | `RepoDO` + D1 `repos_directory` | GitHub VCS / App / Webhook connection metadata. |
| `tfe_organization_membership`, `data.tfe_organization_membership` | D1 `users` | Read/lookup & optional pre-provisioning of users by email. |
| `data.tfe_outputs`, `ephemeral.tfe_outputs` | `WorkspaceDO` + R2 SSE-C `.outputs.json` | Cross-workspace state output sharing with RBAC consumer checks. |
| `tfe_workspace_run` | `WorkspaceDO` + `RunDO` + `RunWorkflow` | Declarative apply/destroy lifecycle runs when orchestrating workspace graphs. |

### 3.2 Supported `hashicorp/tfe` Data Sources & Ephemeral Resources (v1.0)

Data sources are essential for composing workspaces, delegating Workspace Factories per project, and wiring external cloud OIDC trust (AWS/GCP) without duplicating IDs or hardcoding ARNs:

| `hashicorp/tfe` Data / Ephemeral Source | Backing Actor / Endpoint | Primary Bootstrap & Day-2 Use Case |
| --- | --- | --- |
| `data.tfe_organization` | D1 (`GET /api/v2/organizations/:org`) | Look up canonical org metadata & default project ID. |
| `data.tfe_project`, `data.tfe_projects` | `ProjectDO` + D1 directory | Resolve `project_id` by name inside Workspace Factory repos and OIDC trust modules. |
| `data.tfe_workspace`, `data.tfe_workspace_ids` | `WorkspaceDO` + D1 directory | Discover workspaces by name or tag filter (e.g., `tag_names = ["aws-prod"]`) to dynamically grant AWS/GCP OIDC trust or attach Variable Sets! |
| `data.tfe_outputs`, `ephemeral.tfe_outputs` | `WorkspaceDO` + R2 SSE-C `.outputs.json` | **Key Composition Primitive:** Downstream Workspace Factories and app repos read `platform-bootstrap` outputs (`oidc_issuer_url`, `aws_oidc_provider_arn`, `gcp_wif_pool_name`, VPC IDs) with RBAC consumer checks. `ephemeral.tfe_outputs` (Terraform `>=1.10`) keeps sensitive cross-workspace outputs completely out of state! |
| `data.tfe_variables`, `data.tfe_variable_set` | `WorkspaceDO` / `VariableSetDO` | Inspect non-sensitive variable defaults or attach existing shared Variable Sets by name. |
| `data.tfe_team`, `data.tfe_teams` | D1 `teams` | Look up centrally governed Teams inside project Workspace Factories to grant workspace-level overrides. |
| `data.tfe_oauth_client` | `RepoDO` + D1 `repos_directory` | Reference the centrally configured GitHub VCS connection when binding new workspaces. |
| `data.tfe_organization_membership`, `data.tfe_organization_memberships` | D1 `users` | Resolve user IDs by email for explicit ownership/audit queries. |
| `data.tfe_slug` | Local helper (provider-side) | Package local directories into configuration versions when bootstrapping or testing. |

*Also supported via standard Terraform `data.http` + `data.tls_certificate`:*
- `GET https://<hostname>/.well-known/openid-configuration` (OIDC discovery metadata)
- `GET https://<hostname>/.well-known/jwks.json` (live public signing keys + `kid`, usable directly by GCP WIF `jwks_json` or readiness checks!)

### 3.3 Explicitly NOT Supported in v1.0 (Deferred Post-1.0 or N/A)

| `hashicorp/tfe` Resource Family | Status in v1.0 | Reason / Alternative |
| --- | --- | --- |
| `tfe_registry_module`, `tfe_registry_provider`, `tfe_registry_gpg_key`, `tfe_no_code_module` | **Deferred (Post-1.0)** | Private Module & Provider Registries are out of scope for v1.0; source modules directly via GitHub SSH/HTTPS URLs. |
| `tfe_policy`, `tfe_policy_set`, `tfe_policy_set_parameter`, `tfe_opa_version` | **Deferred (Post-1.0)** | Policy-as-code (OPA/Sentinel) deferred post-1.0. |
| `tfe_organization_run_task`, `tfe_workspace_run_task`, `tfe_workspace_run_task_global_settings` | **Deferred (Post-1.0)** | Pre/post-plan Run Task webhooks deferred post-1.0. |
| `tfe_agent_pool`, `tfe_agent_token`, `tfe_agent_pool_allowed_projects` | **Deferred (Post-1.0)** | v1.0 executes exclusively on Cloudflare Containers (`RunnerProvider` port is ready for external agents in v1.1+). |
| `tfe_organization`, `tfe_organization_module_sharing`, `tfe_admin_organization_settings` | **N/A (Single-Org)** | Single organization is fixed at bootstrap in `cloudflare.config.ts` / D1; no multi-org CRUD. |
| `tfe_saml_settings`, `tfe_organization_default_settings` | **N/A (Replaced by Cloudflare Access)** | Cloudflare Access is the sole Web UI & `terraform login` SSO IdP in v1.0, configured directly via `cloudflare_zero_trust_access_*`. |
| `tfe_hyok_*`, `tfe_aws_oidc_configuration`, `tfe_gcp_oidc_configuration`, `tfe_azure_oidc_configuration`, `tfe_vault_oidc_configuration` | **Replaced by Unified OIDC + Hybrid PQ** | HCP's Enterprise HYOK & per-cloud OIDC resources are superseded by our Secrets Store Hybrid PQ `X-Wing` root key and our extensible `oidc_providers` config (supporting AWS, GCP, Anthropic, OpenAI & custom providers uniformly). |
| `tfe_stack`, `tfe_stack_deployment_*`, `tfe_explorer_*`, `tfe_test_variable` | **Out of Scope** | HCP-proprietary Stacks & Explorer UI features. |
| `tfe_notification_configuration`, `tfe_audit_trail_token` | **Post-1.0 / Minimal** | Basic Slack/webhook run notifications & R2 Audit API tokens can be added trivially in v1.1. |

---

## 3.5 End-to-End Cloud OIDC Trust Bootstrapping (`modules/tfclone-oidc-aws` & `modules/tfclone-oidc-gcp`)

One of the highest-leverage things the bootstrap (and downstream Project Workspace Factories) can automate is **creating the AWS and GCP OIDC identity providers and per-workspace IAM roles that trust `tfclone`'s OIDC issuer**, then wiring those Role ARNs / Service Account emails straight back onto the workspaces—closing the loop in a single `terraform apply`.

### Dependency Order & Live JWKS Readiness Check

AWS and GCP OIDC providers depend on our control plane being online and actively serving a valid TLS certificate, `/.well-known/openid-configuration`, and a non-empty `/.well-known/jwks.json`. Both submodules enforce this ordering explicitly with standard `data.http` and `data.tls_certificate` checks (no custom Terraform provider required!):

```hcl
# modules/tfclone-oidc-aws/main.tf

# 1. Gate cloud OIDC trust creation on live OIDC discovery + non-empty JWKS from our running control plane
data "http" "oidc_discovery" {
  url = "${var.issuer_url}/.well-known/openid-configuration"
  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && jsondecode(self.response_body).issuer == var.issuer_url
      error_message = "tfclone OIDC discovery endpoint is not reachable or issuer mismatch."
    }
  }
}

data "http" "oidc_jwks" {
  url = jsondecode(data.http.oidc_discovery.response_body).jwks_uri
  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && length(jsondecode(self.response_body).keys) > 0
      error_message = "tfclone JWKS endpoint returned no active signing keys."
    }
  }
}

data "tls_certificate" "oidc_issuer" {
  url = var.issuer_url
}

# 2. Register tfclone as a trusted OIDC Identity Provider in AWS IAM (once per AWS account)
resource "aws_iam_openid_connect_provider" "tfclone" {
  url             = var.issuer_url
  client_id_list  = var.audiences # e.g. ["aws.workload.identity"]
  thumbprint_list = [data.tls_certificate.oidc_issuer.certificates[0].sha1_fingerprint]

  depends_on = [data.http.oidc_jwks]
}

# 3. Create least-privilege SPLIT Plan (ReadOnly) vs. Apply (Write) IAM Roles per Workspace!
#    Speculative PR plans can ONLY assume the read-only plan role (`run_phase:plan`).
#    Only approved applies can assume the mutating apply role (`run_phase:apply`).
data "aws_iam_policy_document" "workspace_plan_trust" {
  for_each = var.workspace_roles

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.tfclone.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${replace(var.issuer_url, "https://", "")}:aud"
      values   = [var.primary_audience]
    }
    condition {
      test     = "StringEquals"
      variable = "${replace(var.issuer_url, "https://", "")}:sub"
      values   = ["organization:${var.organization}:project:${each.value.project}:workspace:${each.value.workspace}:run_phase:plan"]
    }
  }
}

data "aws_iam_policy_document" "workspace_apply_trust" {
  for_each = var.workspace_roles

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.tfclone.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${replace(var.issuer_url, "https://", "")}:aud"
      values   = [var.primary_audience]
    }
    condition {
      test     = "StringEquals"
      variable = "${replace(var.issuer_url, "https://", "")}:sub"
      values   = ["organization:${var.organization}:project:${each.value.project}:workspace:${each.value.workspace}:run_phase:apply"]
    }
  }
}

resource "aws_iam_role" "plan" {
  for_each           = var.workspace_roles
  name               = "tfclone-${each.value.project}-${each.value.workspace}-plan"
  assume_role_policy = data.aws_iam_policy_document.workspace_plan_trust[each.key].json
}

resource "aws_iam_role" "apply" {
  for_each           = var.workspace_roles
  name               = "tfclone-${each.value.project}-${each.value.workspace}-apply"
  assume_role_policy = data.aws_iam_policy_document.workspace_apply_trust[each.key].json
}

# 4. Close the loop automatically: bind Role ARNs straight to the target tfe_workspace!
data "tfe_workspace" "target" {
  for_each     = var.workspace_roles
  organization = var.organization
  name         = each.value.workspace
}

resource "tfe_variable" "aws_auth" {
  for_each     = var.workspace_roles
  workspace_id = data.tfe_workspace.target[each.key].id
  key          = "TFC_AWS_PROVIDER_AUTH"
  value        = "true"
  category     = "env"
}

resource "tfe_variable" "aws_plan_role" {
  for_each     = var.workspace_roles
  workspace_id = data.tfe_workspace.target[each.key].id
  key          = "TFC_AWS_PLAN_ROLE_ARN"
  value        = aws_iam_role.plan[each.key].arn
  category     = "env"
}

resource "tfe_variable" "aws_apply_role" {
  for_each     = var.workspace_roles
  workspace_id = data.tfe_workspace.target[each.key].id
  key          = "TFC_AWS_APPLY_ROLE_ARN"
  value        = aws_iam_role.apply[each.key].arn
  category     = "env"
}
```

### GCP Workload Identity Federation Submodule (`modules/tfclone-oidc-gcp/`)

Identical pattern for GCP, with optional static `jwks_json` injection from `data.http.oidc_jwks.response_body` (especially useful if your `tfclone` hostname is on a private network or behind strict edge firewall rules where Google's OIDC fetcher cannot directly reach `/.well-known/jwks.json`!):

```hcl
# modules/tfclone-oidc-gcp/main.tf (abridged)
resource "google_iam_workload_identity_pool" "tfclone" {
  workload_identity_pool_id = "tfclone-${var.organization}"
  display_name              = "tfclone OIDC (${var.organization})"
}

resource "google_iam_workload_identity_pool_provider" "tfclone" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.tfclone.workload_identity_pool_id
  workload_identity_pool_provider_id = "tfclone-oidc"

  attribute_mapping = {
    "google.subject"        = "assertion.sub"
    "attribute.project"     = "assertion.terraform_project_name"
    "attribute.workspace"   = "assertion.terraform_workspace_name"
    "attribute.run_phase"   = "assertion.terraform_run_phase"
  }
  attribute_condition = "assertion.terraform_organization_name == '${var.organization}'"

  oidc {
    issuer_uri        = var.issuer_url
    allowed_audiences = var.audiences
    # Optional: pass live JWKS directly for private-network issuers!
    jwks_json         = var.use_static_jwks ? data.http.oidc_jwks.response_body : null
  }
}

# Bind per-workspace split plan / apply GCP Service Accounts and wire TFC_GCP_* env vars via tfe_variable
resource "google_service_account_iam_member" "workspace_apply" {
  for_each           = var.workspace_service_accounts
  service_account_id = google_service_account.apply[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principal://iam.googleapis.com/${google_iam_workload_identity_pool.tfclone.name}/subject/organization:${var.organization}:project:${each.value.project}:workspace:${each.value.workspace}:run_phase:apply"
}
```

### Cross-Workspace Composition via `data.tfe_outputs`

Once `platform-bootstrap` publishes `oidc_issuer_url`, `aws_oidc_provider_arn`, and `gcp_wif_pool_name` as workspace outputs (shared with Project Workspace Factory workspaces), any Project Lead can onboard new AWS/GCP-trusted workspaces in their own repo without ever touching `platform-bootstrap`:

```hcl
data "tfe_outputs" "bootstrap" {
  organization = "acme"
  workspace    = "platform-bootstrap"
}

module "payments_aws_roles" {
  source                = "../modules/tfclone-oidc-aws"
  issuer_url            = data.tfe_outputs.bootstrap.values.oidc_issuer_url
  existing_provider_arn = data.tfe_outputs.bootstrap.values.aws_oidc_provider_arn
  organization          = "acme"
  workspace_roles = {
    "payments/prod-us-east-1" = {
      project   = "payments"
      workspace = "prod-us-east-1"
    }
  }
}
```

---

## 4. Governance Model: What Lives in `bootstrap` vs. Workspace Factories vs. Web UI / Runtime?

### 4.1 Explicit Project & Workspace Management Policy

**Projects and Workspaces can be created, edited, and moved either:**
1. **Declaratively in Terraform** (`platform-bootstrap` or per-project Workspace Factory workspaces via `hashicorp/tfe`), **OR**
2. **Interactively via the Web UI or `/api/v2/*` API.**

Both workflows are first-class citizens in v1.0 — the Web UI does **not** lock out Project or Workspace CRUD. When a Project or Workspace is managed declaratively by Terraform (`managed_by_iac = true`), the Web UI displays a clear **`"IaC-Managed"`** badge to signal declarative ownership and discourage accidental out-of-band console edits.

### 4.2 Recommended 3-Tier Ownership Split

A critical operational question for any self-hosted Terraform Cloud is: **Should literally everything live in the `bootstrap` repo?**

**No — putting users, ephemeral tokens, and 200 application workspaces into a single `bootstrap` state file creates merge bottlenecks and secret leakage.** Instead, organizations that want declarative governance can adopt a clean **3-Tier Ownership Model** (while still retaining full Web UI / `/api/v2/*` creation and management whenever needed):

| Tier | Owned By | What Belongs Here | UI Edit Behavior |
| --- | --- | --- | --- |
| **Tier 1: Platform & Governance** | **`bootstrap` repo (`platform-bootstrap` workspace)** | Cloudflare infra (D1, R2, Access, DNS, Account Tokens), Org settings, **Projects**, **Teams & Cloudflare Access Group mappings**, **Project-level RBAC**, Global & Project **Variable Sets** (non-sensitive), **OIDC provider templates**, GitHub App/Org repo bindings, and the `platform-bootstrap` workspace itself. | Displayed with an **"IaC-Managed (`platform-bootstrap`)"** badge in the Web UI (matching Wireframes #01 & #07) to discourage ad-hoc console drift. |
| **Tier 2: Application Workspaces** | **`bootstrap` initially -> Per-Project "Workspace Factory" workspaces at scale (>30 workspaces)** | Individual app **Workspaces**, workspace-level RBAC overrides, **Run Triggers**, per-workspace **Drift Schedules**, and workspace non-sensitive variables. | Small orgs (<30 workspaces) keep these right in `bootstrap` for simplicity. Larger orgs grant each Project Lead a scoped `tfe_team_token` and a `<project>-workspaces` factory workspace so teams add new environments via PR without touching platform-wide Cloudflare Access or DNS state! |
| **Tier 3: Dynamic Runtime & Secrets** | **Runtime / Cloudflare Access / Out-of-Band (NEVER static in git!)** | **Human Users** (JIT-provisioned on first Cloudflare Access SSO login; team memberships synced dynamically from Access IdP groups on every session—so hiring/offboarding in Okta/Google Workspace takes effect immediately with zero Terraform PRs!), **User API Tokens** (`terraform login`), **Workspace Locks**, **Runs & Approvals**, **State Versions**, and **Write-Only Sensitive Variable Values** (entered via Web UI, CLI, or Terraform `1.11+` `value_wo` write-only arguments from an external secret manager so plaintext secrets never sit in git or state). | Fully interactive in Web UI & Terraform CLI. |

---

## 5. End-to-End Day-0 Bootstrap, Cutover & Break-Glass Sequence

### Phase 1 — Local Day-0 Bootstrap (Local State + `cf` CLI Token)

Because the `tfclone` control plane does not exist yet on Minute 0, Phase 1 executes in **two clean passes** (automated by a thin `pnpm tfclone bootstrap apply` helper or run manually with standard `terraform` + `cf` commands):

1. **Authenticate via `cf` CLI & Generate Repo (`pnpm tfclone bootstrap init`):**
   - Runs `cf auth login` / verifies `CLOUDFLARE_API_TOKEN` (short-lived operator token).
   - Scaffolds `my-org-tf-platform/` with inlined `modules/tfclone-cloudflare/` and `modules/tfclone-org/`.
   - Generates the 32-byte **Hybrid PQ `X-Wing` master decapsulation seed (`PQ_KEK_PRIV_V1`)**, derives its 1,216-byte public key, and prompts the operator to escrow the seed in their offline hardware/enterprise vault.
2. **Pass 1A — Provision Stateful Cloudflare Infra (Local State):**
   ```bash
   terraform init
   terraform apply -var="control_plane_online=false"
   ```
   - Provisions D1 (`read_replication = "auto"`), R2 buckets (`STATE`, `ARTIFACTS`, `AUDIT`), Secrets Store vault, Cloudflare Access policies & Bypass apps, DNS, and the two scoped `cloudflare_account_token`s.
3. **Pass 1B — Seed Root PQ Key, Apply D1 Schema & Deploy Control Plane (`cf` CLI):**
   ```bash
   # Write X-Wing seed directly into Secrets Store (never enters terraform.tfstate!)
   cf secrets-store secret create --store-id "$STORE_ID" --name "tfclone-pq-kek-priv-v1" --value-file "$SEED_FILE"
   # Apply initial D1 schema & seed org + public PQ key + 2-hour one-time `tfc_boot_` token
   cf d1 migrations apply tfclone-org-db --remote
   # Build single lean linux/amd64 tf-runner container, bundle TanStack Start UI, deploy Worker + 8 Noun DOs + 3 v1.0 Workflows
   cf deploy --mode production
   ```
4. **Pass 1C — Configure the Running Service (`hashicorp/tfe` + Admin API):**
   ```bash
   export TFE_TOKEN="$ONE_TIME_BOOTSTRAP_TOKEN"
   terraform apply -var="control_plane_online=true"
   ```
   - Creates all Projects, Teams, Access Group mappings, OIDC templates, GitHub webhook bindings, and the **`platform-bootstrap` workspace** (automatically seeding its encrypted `CLOUDFLARE_API_TOKEN` env var from `cloudflare_account_token.bootstrap_infra`!).
   - Immediately revokes the one-time `tfc_boot_` token.

### Phase 2 — Backend Flip to Self-Hosted GitOps

1. Replace `backend "local" {}` in `backend.tf` with:
   ```hcl
   terraform {
     cloud {
       hostname     = "tf.acme.internal"
       organization = "acme"
       workspaces {
         name = "platform-bootstrap"
       }
     }
   }
   ```
2. Run `terraform login tf.acme.internal` (authenticates via Cloudflare Access SSO + PKCE) and migrate the local bootstrap state into `tfclone`'s Hybrid-PQ encrypted R2 state store:
   ```bash
   terraform init -migrate-state
   rm -f terraform.tfstate terraform.tfstate.backup
   ```
3. Push `my-org-tf-platform` to GitHub (`main`), open a test PR, and verify a **zero-change speculative plan** runs inside a Cloudflare Container with live commit status checks. From this point onward, every platform change flows through GitHub PRs and human-approved applies.

### Phase 3 — Break-Glass Recovery (Total Control-Plane or Access Lockout — Operator CLI / Runbook Only)

> **UI Boundary:** Break-Glass R2 recovery is strictly an **operator CLI and runbook procedure** — it is never surfaced in the Web UI (the Organization `General` screen displays only simple `Local Bootstrap` vs `Cutover` status).

If a bad Cloudflare Access policy or Worker deploy ever locks out all administrators:
1. Retrieve the offline escrowed 32-byte `PQ_KEK_PRIV_Vx` X-Wing seed from the hardware vault and Cloudflare R2 S3 credentials.
2. Pull the latest `platform-bootstrap` `.pqkey.json` sidecar from `STATE_BUCKET` -> run `tfclone recovery unwrap-ssec-key` (offline `@noble/post-quantum` `xwing.decapsulate`) -> download raw `.tfstate` JSON via stock `aws s3api get-object --sse-customer-algorithm AES256 --sse-customer-key ...` (or point stock local `terraform` directly at `backend "s3" { sse_customer_key = ... }`).
3. Temporarily switch `backend.tf` back to local state, run `terraform apply` using a fresh `cf` CLI token to repair Access/DNS/Workers, then flip `backend.tf` back to `cloud {}` and run `terraform init -migrate-state`.

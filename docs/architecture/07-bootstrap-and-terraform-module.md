# 07 — Bootstrap, Self-Hosting Terraform Module & `hashicorp/tfe` Coverage

*Last Updated: December 16, 2026*  
*Companion docs: [Architecture Overview](./README.md) · [01 Monorepo & `cloudflare.config.ts`](./01-monorepo-and-boundaries.md) · [02 Actor State & Hybrid PQ Crypto](./02-actor-state-and-crypto.md) · [05 Auth, RBAC & OIDC](./05-auth-rbac-and-oidc.md) · [06 Frontend Sync & Testing](./06-frontend-sync-bootstrap-and-testing.md) · [08 GitHub Actions & Inbound OIDC](./08-github-actions-and-inbound-oidc.md)*

---

## 1. How Much Can the Standard `cloudflare` Terraform Provider v5 Handle?

The **Cloudflare Terraform Provider v5** (`cloudflare/cloudflare ~> 5.x`, generated directly from Cloudflare's OpenAPI specs) covers **~85% of the stateful Cloudflare infrastructure** required to run `terroir`, while **`cf` CLI (`cf deploy` / `cf secrets-store` / `cf d1 migrations`)** handles the remaining **~15%** where code bundling, Docker Container builds, and out-of-state root-key hygiene belong.

### 1.1 Capability & Responsibility Matrix

| Bootstrap Concern | Standard `cloudflare` Provider v5? | Recommended Owner | Why |
| --- | --- | --- | --- |
| **D1 Database (`read_replication`)** | **Yes** (`cloudflare_d1_database` with native `read_replication = { mode = "auto" }`) | **Terraform (`cloudflare`)** | Declarative provisioning, primary location hint, `prevent_destroy = true`. |
| **R2 Buckets (`STATE`, `ARTIFACTS`, `AUDIT`)** | **Yes** (`cloudflare_r2_bucket`, `cloudflare_r2_bucket_lifecycle`) | **Terraform (`cloudflare`)** | Declarative bucket creation, retention TTLs (`logs/` 90d, `plans/` 30d, `states/` never expire), `prevent_destroy = true`. *(R2 Bucket WORM Locks on `AUDIT_BUCKET` use provider sub-resource where supported or a one-time `cf r2 bucket lock` step.)* |
| **Cloudflare Access SSO & Path Bypass** | **Yes** (`cloudflare_zero_trust_access_policy`, `cloudflare_zero_trust_access_application`, `cloudflare_zero_trust_access_group`) | **Terraform (`cloudflare`)** | Reusable Allow policy + Main UI App (`/*`, `/oauth/authorize`) + Path Bypass Apps (`/.well-known/*`, `/oauth/token`, `/api/*` covering both `/api/v2/*` and `/api/v1/ci/token-exchange`, with optional Access Service Token outer layer). Version-controlled so Access lockouts are reviewable in PRs. |
| **DNS & Custom Domain** | **Yes** (`cloudflare_dns_record`, `cloudflare_workers_custom_domain`) | **Terraform (`cloudflare`)** | Maps `tf.<domain>` cleanly to the Control Plane Worker. |
| **Scoped Account API Tokens** | **Yes** (`cloudflare_account_token`) | **Terraform (`cloudflare`)** | Creates non-user-owned, least-privilege tokens for future `platform-bootstrap` applies and CI `cf deploy` runs—survives employee offboarding and supports scheduled rotation. |
| **Secrets Store Vault & Slot Metadata** | **Yes** (`cloudflare_secrets_store`, `cloudflare_secrets_store_secret`) | **Hybrid: Vault via Terraform; Root Seed Value via `cf secrets-store` (or Write-Only `*_wo`)** | **Critical Secret-Hygiene Rule:** Never write the plaintext `PQ_KEK_PRIV_V1` X-Wing master seed into `terraform.tfstate`! Create the Secrets Store vault in Terraform, and populate the 32-byte X-Wing seed out-of-band via `cf secrets-store` during `bootstrap init` (or via a write-only `value_wo` attribute if supported by the exact provider patch) so the state file never contains its own decryption key. |
| **Worker Code + Static Assets + 7 SQLite DO Migrations + 3 v1.0 Workflows + Single Lean `tf-runner` Container + Isolated `terroir-oidc-gateway` Worker** | Partial (`cloudflare_worker` / `cloudflare_worker_version` exist, but do **not** build/push Dockerfiles, bundle TanStack Start assets, or consume `cloudflare.config.ts`) | **Hybrid: `cf deploy` for code/assets/container; `bootstrap` Terraform for declarative `terroir-oidc-gateway` `oidc_tokens` audience bindings alongside AWS/GCP roles** | `cloudflare.config.ts` (`defineConfig`, `defineContainer`, `ctx.exports`, `--durable-objects-code-update-mode=deferred`, `--containers-rollout=gradual`) is the authoritative deploy engine for code & the single lean `tf-runner` image. Meanwhile, `bootstrap` Terraform manages `terroir-oidc-gateway`'s static `oidc_tokens` bindings declaratively alongside the matching AWS/GCP trust policies so adding a workspace audience and its cloud IAM role happens in one unified apply. |
| **D1 SQL Schema Migrations** | No | **`cf d1 migrations apply`** (invoked during `bootstrap` & CI release pipeline) | Keeps SQL schema evolution transactional and versioned alongside Worker releases. |

### 1.2 Key Architectural Takeaway
**Separate Infrastructure & Org Config (Terraform) from Application Code & Container Releases (`cf deploy`):**
- **Terraform** is the single source of truth for **stateful Cloudflare resources, Zero Trust Access policies, scoped API tokens, `terroir-oidc-gateway` static `oidc_tokens` audience bindings + matching AWS/GCP IAM trust policies, Projects, Teams, RBAC, Variable Sets, Outbound OIDC provider configs, GitHub Actions Inbound OIDC trust rules (`github_oidc_trust_rules`), and API/CLI-driven Workspaces**.
- **`cf deploy`** ships immutable `terroir-control-plane` + `terroir-oidc-gateway` Worker, Static Assets, and single lean `tf-runner` (`linux/amd64`) Container releases from `cloudflare.config.ts` (new Terraform `>1.17` releases require zero container rebuilds or `cf deploy` because `tf-runner` installs and verifies the pinned binary on startup).

---

## 2. Generated Inline Terraform Module Architecture

Rather than forcing organizations to depend on an opaque remote Terraform Registry module before they trust the platform, `pnpm terroir bootstrap init` generates a clean, self-contained **bootstrap repository** with our opinionated modules **inlined directly under `modules/`** for maximum inspectability and agility:

```text
my-org-tf-platform/                       # Organization's own GitHub repo
├── backend.tf                            # Phase 1: local {} -> Phase 2: cloud { hostname = "tf.acme.internal" }
├── providers.tf                          # cloudflare (~> 5.x), tfe (~> 0.65+), terroir-admin helper
├── main.tf                               # ~80 lines of clean, opinionated org config (the only file users edit!)
├── variables.tf                          # Non-secret inputs + ephemeral sensitive bootstrap inputs
├── outputs.tf                            # Service URL, R2 bucket names, Access AUD, break-glass metadata
├── terraform.tfvars                      # Committed non-secret org config
└── modules/                              # Inlined & owned by the org (upgradeable via `terroir bootstrap sync`)
    ├── terroir-cloudflare/               # Layer 1: Cloudflare infra, Access, R2, D1, Secrets Store vault, Account Tokens
    │   ├── d1.tf
    │   ├── r2.tf
    │   ├── access.tf
    │   ├── dns.tf
    │   ├── tokens.tf                     # Scoped cloudflare_account_token resources + rotation
    │   └── outputs.tf
    ├── terroir-org/                      # Layer 2: Self-managed terroir platform configuration
    │   ├── projects.tf                   # tfe_project
    │   ├── teams_rbac.tf                 # tfe_team, tfe_team_project_access, tfe_team_access + Access Group bindings
    │   ├── variable_sets.tf              # tfe_variable_set, tfe_project_variable_set, tfe_workspace_variable_set
    │   ├── workspaces.tf                 # tfe_workspace (API/CLI-driven, no vcs_repo), tfe_workspace_settings, tfe_run_trigger
    │   ├── oidc_and_schedules.tf         # Gateway-backed Outbound OIDC provider configs + cron drift schedules
    │   └── github_oidc.tf                # Declarative github_oidc_trust_rules for GitHub Actions Inbound OIDC (zero secrets!)
    ├── terroir-oidc-aws/                 # Layer 3 (Optional): AWS OIDC provider (trusting oidc.cloudflare.com) + split plan/apply IAM roles + gateway bindings
    └── terroir-oidc-gcp/                 # Layer 3 (Optional): GCP WIF pool/provider (trusting oidc.cloudflare.com) + split plan/apply SAs + gateway bindings
```

### 2.1 What the Organization Actually Writes (`main.tf`)

This is the complete, opinionated experience offered to platform teams:

```hcl
module "cloudflare_infra" {
  source = "./modules/terroir-cloudflare"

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

module "terroir_org" {
  source = "./modules/terroir-org"

  # Activated in Step 2 of Phase 1 once `cf deploy` brings https://tf.acme.internal online
  enabled      = var.control_plane_online
  organization = "acme"
  hostname     = module.cloudflare_infra.hostname

  # Self-hosting bootstrap workspace (API/CLI-driven — no vcs_repo; receives the scoped Cloudflare API token!)
  bootstrap_workspace = {
    project         = "platform-bootstrap"
    name            = "platform-bootstrap"
    auto_apply      = false # Require human approval for changes to the platform itself
    terraform_ver   = "1.17.2"
    cf_api_token    = module.cloudflare_infra.bootstrap_infra_token # Stored write-only Hybrid-PQ encrypted!
  }

  projects = {
    platform-bootstrap = { description = "Self-hosted terroir control plane & org governance" }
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

  # Outbound OIDC Workload Identity configs backed by Cloudflare Managed OIDC (`oidc.cloudflare.com`)
  # via the isolated `terroir-oidc-gateway` Worker (zero self-hosted OIDC RSA signing keys or JWKS!)
  oidc_providers = {
    aws-core-prod = {
      type               = "aws"
      audience_prefix    = "terroir:acme:core-networking:prod-us-east-1" # :plan and :apply static bindings on terroir-oidc-gateway
      plan_role_arn      = "arn:aws:iam::123456789012:role/terroir-core-networking-prod-us-east-1-plan"
      apply_role_arn     = "arn:aws:iam::123456789012:role/terroir-core-networking-prod-us-east-1-apply"
      session_duration_s = 3600
      workspaces         = ["core-networking/prod-us-east-1"]
    }
    gcp-data = {
      type                       = "gcp"
      audience_prefix            = "terroir:acme:data-platform" # Per-project+phase scaling keeps audiences well under GCP's 50-audience limit
      workload_provider_name     = "projects/999/locations/global/workloadIdentityPools/terroir-acme/providers/cloudflare-terroir"
      plan_service_account_email = "terroir-data-plan@acme-data.iam.gserviceaccount.com"
      apply_service_account_email = "terroir-data-apply@acme-data.iam.gserviceaccount.com"
      projects                   = ["data-platform"]
    }
    anthropic-ops = {
      type                = "anthropic" # Uses gateway `bindings.federatedCredential` (/federated) or RFC 8693 exchange
      gateway_binding_key = "FED_ANTHROPIC_OPS"
      projects            = ["product-api"]
    }
  }

  # Inbound GitHub Actions OIDC trust rules (zero GitHub App private keys or webhook secrets! See Doc 08)
  github_oidc_trust_rules = {
    bootstrap-pr-plan = {
      github_org         = "acme"
      github_repo        = "tf-platform"
      ref_pattern        = "refs/pull/*/merge"
      scope_type         = "workspace"
      scope_target       = "platform-bootstrap/platform-bootstrap"
      permissions_preset = "plan"
    }
    bootstrap-main = {
      github_org         = "acme"
      github_repo        = "tf-platform"
      ref_pattern        = "refs/heads/main"
      scope_type         = "workspace"
      scope_target       = "platform-bootstrap/platform-bootstrap"
      permissions_preset = "write"
    }
    network-prod-ci = {
      github_org         = "acme"
      github_repo        = "infra-network"
      ref_pattern        = "refs/heads/main"
      environment        = "production"
      scope_type         = "workspace"
      scope_target       = "core-networking/prod-us-east-1"
      permissions_preset = "write"
    }
  }

  # Optional: small orgs define API/CLI-driven workspaces here (no vcs_repo block in v1.0);
  # larger orgs delegate to per-project Workspace Factory workspaces
  workspaces = {
    "core-networking/prod-us-east-1" = {
      project            = "core-networking"
      terraform_version  = "1.17.2"
      execution_mode     = "remote"
      working_directory  = "envs/prod-us-east-1"
      auto_apply         = false
      drift_schedule     = { cron = "0 */6 * * *", auto_pause_after_failures = 5 }
      run_triggers_from  = ["platform-bootstrap/platform-bootstrap"]
    }
  }
}
```

### 2.2 How the Module Delivers Under the Hood

1. **`modules/terroir-cloudflare/` (Pure `cloudflare` Provider v5):**
   - Creates `cloudflare_d1_database` (`read_replication = { mode = "auto" }`), three `cloudflare_r2_bucket`s (`STATE`, `ARTIFACTS`, `AUDIT`) + `cloudflare_r2_bucket_lifecycle`, `cloudflare_secrets_store` vault, reusable `cloudflare_zero_trust_access_policy` (IdP + MFA), main + 4 path-scoped Bypass `cloudflare_zero_trust_access_application`s, and `cloudflare_workers_custom_domain` / `cloudflare_dns_record`.
   - Creates the two scoped **`cloudflare_account_token`** resources described in Section 2.3 below.
   - Emits a generated `cloudflare.bootstrap.json` / `.env.bootstrap` output artifact containing exact IDs (`d1_database_id`, `secrets_store_id`, `access_aud`, `r2_bucket_names`) consumed automatically by `cf deploy`.

2. **`modules/terroir-org/` (Official `hashicorp/tfe` Provider + Thin Admin Extension):**
   - **~90% standard `hashicorp/tfe` resources:** Every Project (`tfe_project`), Team (`tfe_team`), Team Project/Workspace Access (`tfe_team_project_access`, `tfe_team_access`), API/CLI-driven Workspace (`tfe_workspace` without `vcs_repo {}`, `tfe_workspace_settings`), Variable Set (`tfe_variable_set`, `tfe_*_variable_set`), Variable (`tfe_variable`), and Run Trigger (`tfe_run_trigger`) is provisioned using **100% unmodified official `hashicorp/tfe` resources** hitting our `/api/v2/*` TFC API!
   - **~10% `terroir`-specific configuration** (features that do not exist in HashiCorp's `tfe` provider: Cloudflare Access Group -> Team mappings, GitHub Actions Inbound OIDC trust rules in `github_oidc.tf` -> D1 `github_oidc_trust_rules`, non-AWS/GCP custom OIDC claim templates like Anthropic/OpenAI, and per-workspace cron drift schedules):
     - Exposed on our control plane as clean, idempotent, declarative `PUT /api/v1/admin/...` endpoints (protected by Owner-scoped Bearer token) — requiring **zero GitHub App private keys and zero webhook secrets**!
     - Driven cleanly inside `modules/terroir-org/oidc_and_schedules.tf` and `modules/terroir-org/github_oidc.tf` using Terraform's built-in `terracurl` / `restapi` (or an optional tiny dedicated `terraform-provider-terroir` Go plugin post-1.0) so **zero custom Terraform provider binaries are required to launch v1.0** while keeping 100% declarative drift-checked state!
     - *Zero Raw JWTs in Containers:* Standard AWS/GCP role variables (`TFC_AWS_PLAN_ROLE_ARN`, `TFC_AWS_APPLY_ROLE_ARN`, `TFC_GCP_WORKLOAD_PROVIDER_NAME`) can also be configured via stock `tfe_variable` / `tfe_variable_set` — `RunnerDO` reads them and invokes `env.OIDC_GATEWAY.mintRunCredentials(...)` on `terroir-oidc-gateway`, injecting only short-lived STS credentials and `tfc_exec_` loopback refresh URIs into the container.

### 2.3 Cloudflare API Tokens for Future Deploys & Self-Management

**Yes — creating narrowly scoped, account-owned Cloudflare API tokens inside the bootstrap module is strongly recommended** (Cloudflare's API does not currently accept external OIDC federation for control-plane management, and using a human engineer's `cf` CLI user token breaks when that engineer leaves or rotates MFA).

We deliberately split into **two least-privilege `cloudflare_account_token`s** to isolate blast radius:

| Token Resource | Permissions Granted | Where It Is Stored | Used For |
| --- | --- | --- | --- |
| **`cloudflare_account_token.bootstrap_infra`** | D1 Edit, R2 Storage Edit (metadata/buckets), Zero Trust Access Apps & Policies Edit, DNS Edit, Account API Tokens Edit, Secrets Store Metadata Read | Automatically written by `modules/terroir-org` as a **sensitive `env` variable (`CLOUDFLARE_API_TOKEN`)** on the `platform-bootstrap` workspace (Hybrid-PQ `X-Wing` encrypted inside `WorkspaceDO`, never readable back!) | Future PR speculative plans and approved applies on `platform-bootstrap` managing Cloudflare infra, Access policies, DNS, R2, and D1 autonomously. |
| **`cloudflare_account_token.ci_deploy`** *(optional)* | Workers Scripts Edit, Cloudflare Containers Edit, D1 Migrations Edit, Secrets Store Binding Read | Output (marked `sensitive = true`) for storage in GitHub Actions Secrets on the `terroir` release workflow | Running `cf deploy --durable-objects-code-update-mode=deferred` and `cf d1 migrations apply` whenever upgrading the `terroir` Worker + Container images. |

**Security & Rotation Controls:**
- Both tokens are **Account-owned** (`cloudflare_account_token`), never tied to an individual employee account.
- **No R2 object data read permission** is needed on `ci_deploy`, and `bootstrap_infra` **never has access to Secrets Store secret plaintext values** (only metadata/bindings).
- **Automated Rolling Rotation:** Pair `cloudflare_account_token` with `time_rotating` (`rotation_days = 90`) and `create_before_destroy = true` so `platform-bootstrap` rotates its own Cloudflare API token smoothly with zero downtime!
- **Why keep `cf deploy` separate from `terraform apply`?** Putting `cf deploy` inside a `terraform_data` provisioner ties every simple Team/RBAC/Workspace PR to a slow Docker build & Worker rollout. Keeping `cf deploy` triggered by app version releases (GitHub Actions using `ci_deploy`) means `platform-bootstrap` Terraform runs finish in **seconds** while Worker/Container upgrades remain clean, gated code deployments.

---

## 3. Official `hashicorp/tfe` Provider Support Matrix

Because `terroir` implements the native `/api/v2/*` JSON:API contract verified against upstream `hashicorp/terraform-provider-tfe`'s `TestAccTFE*` acceptance suite ([integration-test-suites.md](../other-implementations/integration-test-suites.md)), organizations can use the unmodified **`hashicorp/tfe`** provider to manage `terroir`.

### 3.1 Supported in v1.0 (Full CRUD + `TestAccTFE*` Verified)

| `hashicorp/tfe` Resource / Data Source | Backing `terroir` Actor / Store | Notes |
| --- | --- | --- |
| `tfe_project`, `data.tfe_project`, `data.tfe_projects` | `ProjectDO` + D1 directory | Full CRUD, project descriptions, workspace grouping. |
| `tfe_workspace`, `data.tfe_workspace`, `data.tfe_workspace_ids` | `WorkspaceDO` + D1 directory | **API/CLI-driven in v1.0** (`tfe_workspace` created **without** `vcs_repo {}`; passing `vcs-repo` returns `422 Unprocessable Entity` directing callers to GitHub Actions Inbound OIDC trust rules). Name, project, tags, Terraform version (`>1.17`), working dir, auto-apply, speculative plans, allow-destroy, remote state sharing. |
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
| `data.tfe_organization_membership`, `data.tfe_organization_memberships` | D1 `users` | Resolve user IDs by email for explicit ownership/audit queries. |
| `data.tfe_slug` | Local helper (provider-side) | Package local directories into configuration versions when bootstrapping or testing. |

*Zero Self-Hosted OIDC Discovery/JWKS Needed:* Because outbound OIDC uses **Cloudflare's Managed OIDC Issuer** (`https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}`) directly, AWS and GCP trust modules require **no `data.http` readiness checks** against `tf.acme.internal/.well-known/openid-configuration` or `/.well-known/jwks.json`!

### 3.3 Explicitly NOT Supported in v1.0 (Deferred Post-1.0 or N/A)

| `hashicorp/tfe` Resource Family | Status in v1.0 | Reason / Alternative |
| --- | --- | --- |
| `tfe_oauth_client`, `data.tfe_oauth_client`, `tfe_workspace.vcs_repo` | **Deferred (Post-1.0)** | Workspaces in v1.0 are **API/CLI-driven** (`tfe_workspace` created without `vcs_repo {}`; passing `vcs-repo` on `POST`/`PATCH` `/api/v2/workspaces` returns a clean JSON:API `422 Unprocessable Entity` directing callers to GitHub Actions Inbound OIDC). GitHub CI uses `github_oidc_trust_rules` + `actions/terroir-run` ([Doc 08](./08-github-actions-and-inbound-oidc.md)); GitHub App / inbound webhooks (`RepoDO`) are deferred post-1.0. |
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

## 3.5 End-to-End Cloud OIDC Trust Bootstrapping (`modules/terroir-oidc-aws` & `modules/terroir-oidc-gcp`)

One of the highest-leverage things `bootstrap` (and downstream Project Workspace Factories) automates is **creating the AWS and GCP OIDC identity providers and split plan/apply IAM roles that trust Cloudflare's Managed OIDC Issuer (`https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}`)**, **declaratively syncing `terroir-oidc-gateway`'s static `oidc_tokens` bindings**, and wiring the resulting Role ARNs / Service Account emails + gateway binding keys straight back onto the workspaces — closing the entire loop in **one unified `terraform apply`**.

### Why No `data.http` Check Against `tf.acme.internal/.well-known/jwks.json` Is Needed

Because `terroir` hosts **zero** self-hosted OIDC discovery or JWKS endpoints and delegates 100% of outbound OIDC signing to **Cloudflare's Managed OIDC Authority** (`https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}`):
1. AWS IAM and GCP Workload Identity Federation trust Cloudflare's always-on, globally distributed managed OIDC issuer directly — even if `tf.acme.internal` is behind strict private networking or Zero Trust firewall rules!
2. **Unified Gateway Binding Sync:** `modules/terroir-cloudflare` / `bootstrap` declaratively updates `terroir-oidc-gateway`'s static `oidc_tokens` bindings (via `cloudflare_worker_version` / generated `oidc-gateway` bindings manifest) from the exact same `var.workspace_roles` map used by `modules/terroir-oidc-aws` and `modules/terroir-oidc-gcp`, so adding a workspace audience and its AWS/GCP trust policy stays 100% atomic with zero drift.
3. **Cloud Provider Audience Limit Scaling (`audience_granularity`):**
   - **AWS IAM limit:** **100 `client_id_list` audiences per OIDC provider** (max 50 workspaces at 2 phases each).
   - **GCP WIF limit:** **50 `allowed_audiences` per WIF provider** (max 25 workspaces at 2 phases each).
   - Both submodules support `audience_granularity = "workspace"` (`terroir:<org>:<project>:<workspace>:<plan|apply>`, default for <=40 AWS / <=20 GCP workspaces) and `audience_granularity = "project"` (`terroir:<org>:<project>:<plan|apply>`, recommended at **>40 workspaces**) so organizations scale effortlessly without hitting cloud provider audience caps!

### AWS OIDC Trust Submodule (`modules/terroir-oidc-aws/`)

```hcl
# modules/terroir-oidc-aws/main.tf

locals {
  issuer_url  = "https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}"
  issuer_host = "oidc.cloudflare.com/accounts/${var.cloudflare_account_id}"

  # Per-workspace+phase by default; switch `audience_granularity = "project"` at >40 workspaces
  # to stay comfortably below AWS IAM's 100 `client_id_list` audiences/provider limit!
  plan_audiences = {
    for k, v in var.workspace_roles : k => (
      var.audience_granularity == "project"
      ? "terroir:${var.organization}:${v.project}:plan"
      : "terroir:${var.organization}:${v.project}:${v.workspace}:plan"
    )
  }
  apply_audiences = {
    for k, v in var.workspace_roles : k => (
      var.audience_granularity == "project"
      ? "terroir:${var.organization}:${v.project}:apply"
      : "terroir:${var.organization}:${v.project}:${v.workspace}:apply"
    )
  }
  all_audiences = distinct(concat(values(local.plan_audiences), values(local.apply_audiences)))
}

# 1. Register Cloudflare's Managed OIDC Issuer directly in AWS IAM (no data.http JWKS check needed!)
resource "aws_iam_openid_connect_provider" "cloudflare_terroir" {
  url            = local.issuer_url
  client_id_list = local.all_audiences # Must stay <= 100 (AWS IAM limit; use per-project+phase at >40 workspaces)
}

# 2. Declaratively sync static `oidc_tokens` bindings onto the isolated `terroir-oidc-gateway` Worker
#    (`workersDev: false`, zero public routes) in the same Terraform apply so gateway bindings and
#    AWS IAM trust policies never drift out of sync.
#    (Emitted into `terroir-oidc-gateway`'s `cloudflare_worker_version` bindings / generated binding map.)

# 3. Create least-privilege SPLIT Plan (ReadOnly) vs. Apply (Write) IAM Roles!
#    Every role enforces BOTH:
#      (a) `sub == "worker:<GATEWAY_WORKER_ID>"` (ONLY our isolated production gateway Worker — never `:dev` or other Workers!)
#      (b) `aud == "terroir:<org>:<project>:<workspace>:<plan|apply>"` (exact workspace/project + phase isolation!)
data "aws_iam_policy_document" "workspace_plan_trust" {
  for_each = var.workspace_roles

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.cloudflare_terroir.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:sub"
      values   = ["worker:${var.gateway_worker_id}"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:aud"
      values   = [local.plan_audiences[each.key]]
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
      identifiers = [aws_iam_openid_connect_provider.cloudflare_terroir.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:sub"
      values   = ["worker:${var.gateway_worker_id}"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:aud"
      values   = [local.apply_audiences[each.key]]
    }
  }
}

resource "aws_iam_role" "plan" {
  for_each           = var.workspace_roles
  name               = "terroir-${each.value.project}-${each.value.workspace}-plan"
  assume_role_policy = data.aws_iam_policy_document.workspace_plan_trust[each.key].json
}

resource "aws_iam_role" "apply" {
  for_each           = var.workspace_roles
  name               = "terroir-${each.value.project}-${each.value.workspace}-apply"
  assume_role_policy = data.aws_iam_policy_document.workspace_apply_trust[each.key].json
}

# 4. Close the loop automatically: bind split Role ARNs straight to the target tfe_workspace!
#    RunnerDO reads these and calls `env.OIDC_GATEWAY.mintRunCredentials(...)` -> AWS STS
#    (`RoleSessionName = "terroir-${runId}"`), injecting short-lived creds + loopback refresh URI
#    so raw Cloudflare OIDC JWTs NEVER enter the container.
data "tfe_workspace" "target" {
  for_each     = var.workspace_roles
  organization = var.organization
  name         = each.value.workspace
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

### GCP Workload Identity Federation Submodule (`modules/terroir-oidc-gcp/`)

Identical zero-JWKS-fetch pattern for GCP — trusts `https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}` directly, enforces `assertion.sub == 'worker:<GATEWAY_WORKER_ID>'`, and binds split `plan` / `apply` Service Accounts to exact `assertion.aud` values:

```hcl
# modules/terroir-oidc-gcp/main.tf (abridged)
locals {
  issuer_url = "https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}"
  # Note: GCP enforces a 50 `allowed_audiences` limit per WIF provider.
  # Use `audience_granularity = "project"` (`terroir:<org>:<project>:<plan|apply>`) above ~20 GCP workspaces!
  plan_audiences = {
    for k, v in var.workspace_service_accounts : k => (
      var.audience_granularity == "project"
      ? "terroir:${var.organization}:${v.project}:plan"
      : "terroir:${var.organization}:${v.project}:${v.workspace}:plan"
    )
  }
  apply_audiences = {
    for k, v in var.workspace_service_accounts : k => (
      var.audience_granularity == "project"
      ? "terroir:${var.organization}:${v.project}:apply"
      : "terroir:${var.organization}:${v.project}:${v.workspace}:apply"
    )
  }
  all_audiences = distinct(concat(values(local.plan_audiences), values(local.apply_audiences)))
}

resource "google_iam_workload_identity_pool" "terroir" {
  workload_identity_pool_id = "terroir-${var.organization}"
  display_name              = "terroir Managed OIDC (${var.organization})"
}

resource "google_iam_workload_identity_pool_provider" "cloudflare_terroir" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.terroir.workload_identity_pool_id
  workload_identity_pool_provider_id = "cloudflare-terroir"

  attribute_mapping = {
    "google.subject" = "assertion.sub"
    "attribute.aud"  = "assertion.aud"
  }
  # Enforce that ONLY our isolated production `terroir-oidc-gateway` Worker can exchange tokens!
  attribute_condition = "assertion.sub == 'worker:${var.gateway_worker_id}'"

  oidc {
    issuer_uri        = local.issuer_url
    allowed_audiences = local.all_audiences # Must stay <= 50 (GCP WIF limit)
  }
}

# Bind split plan / apply GCP Service Accounts to exact `assertion.aud` values
resource "google_service_account_iam_member" "workspace_plan" {
  for_each           = var.workspace_service_accounts
  service_account_id = google_service_account.plan[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.terroir.name}/attribute.aud/${local.plan_audiences[each.key]}"
}

resource "google_service_account_iam_member" "workspace_apply" {
  for_each           = var.workspace_service_accounts
  service_account_id = google_service_account.apply[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.terroir.name}/attribute.aud/${local.apply_audiences[each.key]}"
}
```

### Cross-Workspace Composition via `data.tfe_outputs`

Once `platform-bootstrap` publishes `cloudflare_account_id`, `oidc_issuer_url` (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`), `gateway_worker_id`, `aws_oidc_provider_arn`, and `gcp_wif_pool_name` as workspace outputs (shared with Project Workspace Factory workspaces), any Project Lead can onboard new AWS/GCP-trusted roles in their own repo without duplicating provider setup:

```hcl
data "tfe_outputs" "bootstrap" {
  organization = "acme"
  workspace    = "platform-bootstrap"
}

module "payments_aws_roles" {
  source                = "../modules/terroir-oidc-aws"
  cloudflare_account_id = data.tfe_outputs.bootstrap.values.cloudflare_account_id
  gateway_worker_id     = data.tfe_outputs.bootstrap.values.gateway_worker_id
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

Both workflows are first-class citizens in v1.0 — the Web UI does **not** lock out Project, Workspace, or GitHub Actions OIDC rule CRUD. When a Project, Workspace, or trust rule is managed declaratively by Terraform (`managed_by_iac = true`), the Web UI displays a clear **`"IaC-Managed"`** badge to signal declarative ownership and discourage accidental out-of-band console edits. In addition to Terraform (`modules/terroir-org/github_oidc.tf`), each Workspace's **Settings** page includes a dedicated **GitHub Actions OIDC Callers** card displaying workspace + inherited project rules, `+ Allow Caller`, and a dry-run **Test OIDC Claims** simulator.

### 4.2 Recommended 3-Tier Ownership Split

A critical operational question for any self-hosted Terraform Cloud is: **Should literally everything live in the `bootstrap` repo?**

**No — putting users, ephemeral tokens, and 200 application workspaces into a single `bootstrap` state file creates merge bottlenecks and secret leakage.** Instead, organizations that want declarative governance can adopt a clean **3-Tier Ownership Model** (while still retaining full Web UI / `/api/v2/*` creation and management whenever needed):

| Tier | Owned By | What Belongs Here | UI Edit Behavior |
| --- | --- | --- | --- |
| **Tier 1: Platform & Governance** | **`bootstrap` repo (`platform-bootstrap` workspace)** | Cloudflare infra (D1, R2, Access, DNS, Account Tokens), Org settings, **Projects**, **Teams & Cloudflare Access Group mappings**, **Project-level RBAC**, Global & Project **Variable Sets** (non-sensitive), **Outbound OIDC provider templates**, **Org/Project GitHub Actions Inbound OIDC trust rules (`github_oidc_trust_rules`)**, and the `platform-bootstrap` workspace itself. | Displayed with an **"IaC-Managed (`platform-bootstrap`)"** badge in the Web UI (matching Wireframes #01 & #07) to discourage ad-hoc console drift. |
| **Tier 2: Application Workspaces** | **`bootstrap` initially -> Per-Project "Workspace Factory" workspaces at scale (>30 workspaces)** | Individual API/CLI-driven app **Workspaces**, workspace-level RBAC overrides, workspace **GitHub Actions OIDC trust rules** (also inspectable/testable in each Workspace's **Settings -> GitHub Actions OIDC Callers** card), **Run Triggers**, per-workspace **Drift Schedules**, and workspace non-sensitive variables. | Small orgs (<30 workspaces) keep these right in `bootstrap` for simplicity. Larger orgs grant each Project Lead a scoped `tfe_team_token` and a `<project>-workspaces` factory workspace so teams add new environments via PR without touching platform-wide Cloudflare Access or DNS state! |
| **Tier 3: Dynamic Runtime & Secrets** | **Runtime / Cloudflare Access / Out-of-Band (NEVER static in git!)** | **Human Users** (JIT-provisioned on first Cloudflare Access SSO login; team memberships synced dynamically from Access IdP groups on every session—so hiring/offboarding in Okta/Google Workspace takes effect immediately with zero Terraform PRs!), **User API Tokens** (`terraform login`), **Workspace Locks**, **Runs & Approvals**, **State Versions**, and **Write-Only Sensitive Variable Values** (entered via Web UI, CLI, or Terraform `1.11+` `value_wo` write-only arguments from an external secret manager so plaintext secrets never sit in git or state). | Fully interactive in Web UI & Terraform CLI. |

---

## 5. End-to-End Day-0 Bootstrap, Cutover & Break-Glass Sequence

### Phase 1 — Local Day-0 Bootstrap (Local State + `cf` CLI Token)

Because the `terroir` control plane does not exist yet on Minute 0, Phase 1 executes in **two clean passes** (automated by a thin `pnpm terroir bootstrap apply` helper or run manually with standard `terraform` + `cf` commands):

1. **Authenticate via `cf` CLI & Generate Repo (`pnpm terroir bootstrap init`):**
   - Runs `cf auth login` / verifies `CLOUDFLARE_API_TOKEN` (short-lived operator token).
   - Scaffolds `my-org-tf-platform/` with inlined `modules/terroir-cloudflare/` and `modules/terroir-org/`.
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
   cf secrets-store secret create --store-id "$STORE_ID" --name "terroir-pq-kek-priv-v1" --value-file "$SEED_FILE"
   # Apply initial D1 schema & seed org + public PQ key + 2-hour one-time `tfc_boot_` token
   cf d1 migrations apply terroir-org-db --remote
   # Deploy isolated private OIDC Gateway Worker first (`workersDev: false`, zero public routes)
   cf deploy --config apps/oidc-gateway/cloudflare.config.ts --mode production
   # Build single lean linux/amd64 tf-runner container, bundle TanStack Start UI, deploy Control Plane Worker (bound via env.OIDC_GATEWAY) + 7 Noun DOs + 3 v1.0 Workflows
   cf deploy --config apps/control-plane/cloudflare.config.ts --mode production
   ```
4. **Pass 1C — Configure the Running Service (`hashicorp/tfe` + Admin API):**
   ```bash
   export TFE_TOKEN="$ONE_TIME_BOOTSTRAP_TOKEN"
   terraform apply -var="control_plane_online=true"
   ```
   - Creates all Projects, Teams, Access Group mappings, Outbound OIDC templates, declarative GitHub Actions Inbound OIDC trust rules (`github_oidc_trust_rules` — zero GitHub App private keys or webhook secrets!), and the API/CLI-driven **`platform-bootstrap` workspace** (automatically seeding its encrypted `CLOUDFLARE_API_TOKEN` env var from `cloudflare_account_token.bootstrap_infra`!).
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
2. Run `terraform login tf.acme.internal` (authenticates via Cloudflare Access SSO + PKCE) and migrate the local bootstrap state into `terroir`'s Hybrid-PQ encrypted R2 state store:
   ```bash
   terraform init -migrate-state
   rm -f terraform.tfstate terraform.tfstate.backup
   ```
3. Push `my-org-tf-platform` to GitHub (`main`) with a workflow invoking `actions/terroir-run`, open a test PR, and verify GitHub Actions exchanges its OIDC JWT (`POST /api/v1/ci/token-exchange` -> 15-min `tfc_ci_`) and runs a **zero-change speculative plan** inside a Cloudflare Container with a native GitHub Check Run and PR summary comment. From this point onward, every platform change flows through GitHub PRs and human-approved applies.

### Phase 3 — Break-Glass Recovery (Total Control-Plane or Access Lockout — Operator CLI / Runbook Only)

> **UI Boundary:** Break-Glass R2 recovery is strictly an **operator CLI and runbook procedure** — it is never surfaced in the Web UI (the Organization `General` screen displays only simple `Local Bootstrap` vs `Cutover` status).

If a bad Cloudflare Access policy or Worker deploy ever locks out all administrators:
1. Retrieve the offline escrowed 32-byte `PQ_KEK_PRIV_Vx` X-Wing seed from the hardware vault and Cloudflare R2 S3 credentials.
2. Pull the latest `platform-bootstrap` `.pqkey.json` sidecar from `STATE_BUCKET` -> run `terroir recovery unwrap-ssec-key` (offline `@noble/post-quantum` `xwing.decapsulate`) -> download raw `.tfstate` JSON via stock `aws s3api get-object --sse-customer-algorithm AES256 --sse-customer-key ...` (or point stock local `terraform` directly at `backend "s3" { sse_customer_key = ... }`).
3. Temporarily switch `backend.tf` back to local state, run `terraform apply` using a fresh `cf` CLI token to repair Access/DNS/Workers, then flip `backend.tf` back to `cloud {}` and run `terraform init -migrate-state`.

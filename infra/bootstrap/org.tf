# Activate once the custom domain is serving Terroir.
variable "management_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

provider "tfe" {
  hostname = var.installation.hostname
  token    = var.management_token
}

provider "restapi" {
  uri                  = "https://${var.installation.hostname}"
  headers              = { Authorization = "Bearer ${var.management_token}" }
  create_method        = "PUT"
  write_returns_object = true
}

# The service creates its single organization on startup. Take ownership
# by name on the first apply without issuing a second create request.
import {
  to = tfe_organization.this
  id = var.installation.organization
}

resource "tfe_organization" "this" {
  name  = var.installation.organization
  email = var.installation.owner_email

  lifecycle {
    prevent_destroy = true
    # Access, workspace permissions and run policy govern these settings.
    # The provider would otherwise try to write its own TFC defaults.
    ignore_changes = [
      collaborator_auth_policy,
      allow_force_delete_workspaces,
      speculative_plan_management_enabled,
    ]
  }
}

resource "tfe_project" "bootstrap" {
  organization = tfe_organization.this.name
  name         = "platform-bootstrap"
  description  = "Platform infrastructure and governance"
}

resource "tfe_workspace" "bootstrap" {
  organization           = tfe_organization.this.name
  project_id             = tfe_project.bootstrap.id
  name                   = "platform-bootstrap"
  terraform_version      = "1.17.3"
  speculative_enabled    = false
  auto_apply             = false
  auto_apply_run_trigger = false
  allow_destroy_plan     = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "tfe_workspace_settings" "bootstrap" {
  workspace_id        = tfe_workspace.bootstrap.id
  execution_mode      = "remote"
  global_remote_state = false
}

resource "tfe_variable" "cloudflare" {
  workspace_id = tfe_workspace.bootstrap.id
  key          = "CLOUDFLARE_API_TOKEN"
  category     = "env"
  sensitive    = true
  value_wo     = module.platform.bootstrap_token
}

# Configure only after cutover and a clean owner run.
module "bootstrap_github" {
  source    = "./modules/terroir-github-oidc"
  workspace = tfe_workspace.bootstrap
  rules     = local.bootstrap_github
}

output "bootstrap_workspace_id" {
  value = tfe_workspace.bootstrap.id
}

module "workspaces" {
  source   = "./modules/terroir-workspace"
  for_each = local.workspaces

  name                      = each.key
  project                   = each.value.project
  directory                 = try(each.value.directory, "")
  drift_cron                = try(each.value.drift_cron, null)
  github_oidc               = try(each.value.github_oidc, {})
  cloud_grants              = try(each.value.cloud_grants, {})
  execution_mode            = try(each.value.execution_mode, "remote")
  auto_apply                = try(each.value.auto_apply, false)
  remote_state_consumer_ids = lookup(local.workspace_consumers, each.key, [])
}

module "cloud_grant_gateway" {
  source  = "./modules/terroir-cloud-grant-gateway"
  release = local.terroir_version
  grants  = flatten(values(module.workspaces)[*].gateway_grants)
}

output "terroir_version" {
  value = module.cloud_grant_gateway.release
}

output "gateway_manifest" {
  value = module.cloud_grant_gateway.manifest
}

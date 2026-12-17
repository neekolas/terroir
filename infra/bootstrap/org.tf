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
  rules = {
    # main = {
    #   repository          = "acme/platform"
    #   repository_id       = "12345"
    #   repository_owner_id = "67890"
    #   workflow            = "platform.yml"
    #   events              = ["push"]
    #   ref                 = "refs/heads/main"
    #   environment         = "production"
    #   permission          = "queue"
    # }
  }
}

output "bootstrap_workspace_id" {
  value = tfe_workspace.bootstrap.id
}

output "gateway_manifest" {
  value = {
    version = 1
    # With the small organization example, replace [] with
    # flatten(values(module.workspaces)[*].gateway_grants)
    grants = []
  }
}

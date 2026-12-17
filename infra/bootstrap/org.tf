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

module "org" {
  source          = "./modules/terroir-org"
  organization    = var.installation.organization
  bootstrap_token = module.platform.bootstrap_token

  # Example tenant configuration. Map keys identify projects and workspaces.
  # projects = { network = { description = "Network infrastructure" } }
  # workspaces = { prod = { project = "network", cron = "0 1 * * *" } }
  # teams = { netops = { groups = ["network-team"], projects = { network = "admin" } } }
  # variable_sets = { region = { projects = ["network"], env = { AWS_REGION = "us-west-2" } } }
  # bootstrap_push = {
  #   repository = "acme/platform"
  #   repository_id = "12345"
  #   repository_owner_id = "67890"
  #   workflow = "platform.yml"
  #   environment = "production"
  # }
}

output "workspace_ids" {
  value = module.org.workspace_ids
}

output "gateway_manifest" {
  value = module.org.gateway_manifest
}

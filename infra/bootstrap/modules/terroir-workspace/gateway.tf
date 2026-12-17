variable "cloud_grants" {
  description = "Plan and apply destinations validated by terroir-workspace-grants."
  type = map(object({
    aws = optional(object({ roleArn = string }))
    gcp = optional(object({ provider = string, serviceAccount = string }))
  }))
  default = {}
}

module "grants" {
  source       = "../terroir-workspace-grants"
  workspace    = tfe_workspace.this
  project      = var.project
  cloud_grants = var.cloud_grants
}

output "gateway_grants" {
  value = module.grants.gateway_grants
}

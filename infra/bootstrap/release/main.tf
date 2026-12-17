# Optional independent root. Keep this state offline and outside Terroir.
terraform {
  required_version = "= 1.17.3"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "= 5.30.0" }
  }
}

variable "account_id" { type = string }
variable "prefix" { type = string }

module "release" {
  source     = "../modules/account-token"
  account_id = var.account_id
  name       = "${var.prefix}-release"
  permissions = [
    "Containers Write",
    "D1 Write",
    "Secrets Store Write",
    "Workers Scripts Write",
  ]
}

locals {
  token_source = module.release
}

output "deploy_token" {
  value     = local.token_source.token
  sensitive = true
  precondition {
    condition     = local.token_source.active_with_value
    error_message = "The release token is inactive or missing its one-time value. Replace it from a trusted operator session."
  }
}

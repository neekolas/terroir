terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}

variable "account_id" { type = string }
variable "name" { type = string }
variable "permissions" { type = list(string) }

data "cloudflare_account_api_token_permission_groups" "available" {
  account_id = var.account_id
}

locals {
  # Limit lookup to the account scope. Missing or ambiguous groups fail closed.
  groups = {
    for g in data.cloudflare_account_api_token_permission_groups.available.permission_groups :
    g.name => g.id... if contains(g.scopes, "com.cloudflare.api.account")
  }
}

resource "cloudflare_account_token" "this" {
  account_id = var.account_id
  name       = var.name
  policies = [{
    effect            = "allow"
    resources         = jsonencode({ "com.cloudflare.api.account.${var.account_id}" = "*" })
    permission_groups = [for name in var.permissions : { id = one(local.groups[name]) }]
  }]
  lifecycle {
    prevent_destroy = true
  }
}

output "token" {
  value     = cloudflare_account_token.this.value
  sensitive = true
}

# Only the selected token must be usable. A disabled token can stay tracked
# while an operator provisions and verifies its replacement.
output "active_with_value" {
  value     = cloudflare_account_token.this.status == "active" && try(length(cloudflare_account_token.this.value) > 0, false)
  sensitive = true
}

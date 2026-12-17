terraform {
  required_version = "= 1.17.3"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "= 5.30.0" }
    tfe        = { source = "hashicorp/tfe", version = "= 0.84.0" }
    restapi    = { source = "Mastercard/restapi", version = "= 2.0.1" }
  }
}

# The prefix must be unique across all deployments in this account.
variable "installation" {
  type = object({
    account_id                = string
    zone_id                   = string
    prefix                    = string
    hostname                  = string
    organization              = string
    owner_email               = string
    team_domain               = string
    idp_id                    = string
    email_domain              = optional(string)
    require_mfa               = optional(bool, true)
    existing_store_id         = optional(string)
    max_body_bytes            = optional(number, 99614720)
    verified_body_limit_bytes = optional(number, 99614720)
    run_retention_days        = optional(number, 30)
    max_apply_minutes         = optional(number, 120)
    approval_timeout_days     = optional(number, 7)
    require_approval_comment  = optional(bool, false)
  })
  validation {
    condition = alltrue([
      can(regex("^[a-z][a-z0-9-]{1,26}[a-z0-9]$", var.installation.prefix)),
      can(regex("^[a-zA-Z0-9_-]+$", var.installation.organization)),
      can(regex("^[a-z0-9-]+([.][a-z0-9-]+)+$", var.installation.hostname)),
      can(regex("^[a-z0-9-]+[.]cloudflareaccess[.]com$", var.installation.team_domain)),
      can(regex("^[a-f0-9]{32}$", var.installation.account_id)),
      can(regex("^[a-f0-9]{32}$", var.installation.zone_id)),
      can(regex("^[^@ ]+@[^@ ]+$", var.installation.owner_email)),
      var.installation.max_body_bytes <= var.installation.verified_body_limit_bytes,
      var.installation.max_body_bytes > 0 && floor(var.installation.max_body_bytes) == var.installation.max_body_bytes,
      var.installation.run_retention_days >= 1 && var.installation.run_retention_days <= 36500 && floor(var.installation.run_retention_days) == var.installation.run_retention_days,
      var.installation.max_apply_minutes >= 1 && var.installation.max_apply_minutes <= 1440 && floor(var.installation.max_apply_minutes) == var.installation.max_apply_minutes,
      var.installation.approval_timeout_days >= 1 && var.installation.approval_timeout_days <= 30 && floor(var.installation.approval_timeout_days) == var.installation.approval_timeout_days,
      length(trimspace(var.installation.idp_id)) > 0,
    ])
    error_message = "Use a unique lowercase prefix, valid IDs, organization slug, lowercase hostnames and an owner email. Set retention to 1–36500 days, apply to 1–1440 minutes and approval to 1–30 days. Use whole numbers and verify every hop before increasing the request limit."
  }
}

# Pin the identity in the first local state. The same resource travels with
# that state at cutover. Access and the Worker must agree on the owner.
resource "terraform_data" "installation_identity" {
  triggers_replace = {
    account_id        = var.installation.account_id
    zone_id           = var.installation.zone_id
    prefix            = var.installation.prefix
    hostname          = var.installation.hostname
    organization      = var.installation.organization
    owner_email       = var.installation.owner_email
    team_domain       = var.installation.team_domain
    idp_id            = var.installation.idp_id
    existing_store_id = var.installation.existing_store_id
  }
  lifecycle {
    prevent_destroy = true
  }
}

module "platform" {
  source = "./modules/terroir-cloudflare"
  # Keep the guard on the dependency path even for a targeted Access plan.
  installation = merge(var.installation, terraform_data.installation_identity.triggers_replace)
}

variable "seeded_tunables" {
  description = "The installer supplies the original Worker settings while attaching the domain and creating the organization."
  type        = map(string)
  default     = {}
}

output "bindings" {
  value = module.platform.bindings
  precondition {
    # Comparing the whole output can defer this check until after apply when
    # a provider returns an unknown ID. These settings are known at plan time.
    condition     = alltrue([for key, value in var.seeded_tunables : module.platform.bindings[key] == value])
    error_message = "Restore the settings used at seed. Change Worker settings after verifying cutover."
  }
}

terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}

variable "installation" {
  type = object({
    account_id               = string
    zone_id                  = string
    prefix                   = string
    hostname                 = string
    organization             = string
    owner_email              = string
    team_domain              = string
    idp_id                   = string
    email_domain             = optional(string)
    require_mfa              = optional(bool, true)
    existing_store_id        = optional(string)
    max_body_bytes           = optional(number, 99614720)
    run_retention_days       = optional(number, 30)
    max_apply_minutes        = optional(number, 120)
    approval_timeout_days    = optional(number, 7)
    require_approval_comment = optional(bool, false)
  })
}

locals {
  cfg = var.installation
}

resource "cloudflare_d1_database" "directory" {
  account_id       = local.cfg.account_id
  name             = "${local.cfg.prefix}-directory"
  read_replication = { mode = "auto" }
  lifecycle {
    prevent_destroy = true
  }
}

# A blanket age-based lifecycle can destroy live plans or recovery data.
# Only the application may expire closed-run artifacts after a reference check.
resource "cloudflare_r2_bucket" "storage" {
  for_each      = toset(["state", "artifacts", "audit"])
  account_id    = local.cfg.account_id
  name          = "${local.cfg.prefix}-${each.key}"
  force_destroy = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_secrets_store" "keys" {
  count      = local.cfg.existing_store_id == null ? 1 : 0
  account_id = local.cfg.account_id
  name       = "${local.cfg.prefix}-keys"
  lifecycle {
    prevent_destroy = true
  }
}

output "bindings" {
  value = {
    CLOUDFLARE_ACCOUNT_ID    = local.cfg.account_id
    WORKER_NAME              = "${local.cfg.prefix}-control-plane"
    GATEWAY_NAME             = "${local.cfg.prefix}-oidc-gateway"
    D1_DATABASE_ID           = cloudflare_d1_database.directory.id
    D1_DATABASE_NAME         = cloudflare_d1_database.directory.name
    SECRETS_STORE_ID         = local.cfg.existing_store_id != null ? local.cfg.existing_store_id : cloudflare_secrets_store.keys[0].id
    PQ_KEK_SECRET_NAME       = "${local.cfg.prefix}-pq-kek-priv-v1"
    STATE_BUCKET_NAME        = cloudflare_r2_bucket.storage["state"].name
    ARTIFACTS_BUCKET_NAME    = cloudflare_r2_bucket.storage["artifacts"].name
    AUDIT_BUCKET_NAME        = cloudflare_r2_bucket.storage["audit"].name
    APP_ORIGIN               = "https://${local.cfg.hostname}"
    ORG_NAME                 = local.cfg.organization
    ACCESS_TEAM_DOMAIN       = local.cfg.team_domain
    ACCESS_AUD               = cloudflare_zero_trust_access_application.ui.aud
    OWNER_EMAIL              = local.cfg.owner_email
    MAX_BODY_BYTES           = tostring(local.cfg.max_body_bytes)
    RUN_RETENTION_DAYS       = tostring(local.cfg.run_retention_days)
    MAX_APPLY_MINUTES        = tostring(local.cfg.max_apply_minutes)
    APPROVAL_TIMEOUT_DAYS    = tostring(local.cfg.approval_timeout_days)
    REQUIRE_APPROVAL_COMMENT = tostring(local.cfg.require_approval_comment)
  }
}

# Custom Domain creates the DNS record. The runner can refresh the domain,
# but changes requiring Worker or account token writes need an operator.
module "management" {
  source     = "../account-token"
  account_id = local.cfg.account_id
  name       = "${local.cfg.prefix}-infrastructure"
  permissions = [
    "Access: Apps and Policies Write",
    "Account API Tokens Read",
    "D1 Write",
    "Secrets Store Read",
    "Workers R2 Storage Write",
    "Workers Scripts Read",
  ]
}

locals {
  token_source = module.management
}

output "bootstrap_token" {
  value     = local.token_source.token
  sensitive = true
  precondition {
    condition     = local.token_source.active_with_value
    error_message = "The infrastructure token is inactive or missing its one-time value. Replace it from a trusted operator session."
  }
}

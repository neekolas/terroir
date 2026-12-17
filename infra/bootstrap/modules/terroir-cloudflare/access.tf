resource "cloudflare_zero_trust_access_policy" "members" {
  account_id = local.cfg.account_id
  name       = "${local.cfg.prefix} members"
  decision   = "allow"
  include = concat([{ email = { email = local.cfg.owner_email } }],
  local.cfg.email_domain == null ? [] : [{ email_domain = { domain = local.cfg.email_domain } }])
  require = local.cfg.require_mfa ? [{ auth_method = { auth_method = "mfa" } }] : []
}

resource "cloudflare_zero_trust_access_application" "ui" {
  account_id                 = local.cfg.account_id
  name                       = "${local.cfg.prefix} console"
  type                       = "self_hosted"
  domain                     = local.cfg.hostname
  allowed_idps               = [local.cfg.idp_id]
  policies                   = [{ id = cloudflare_zero_trust_access_policy.members.id, precedence = 1 }]
  session_duration           = "8h"
  http_only_cookie_attribute = true
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "machine" {
  account_id = local.cfg.account_id
  name       = "${local.cfg.prefix} machine clients"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

# The more specific path wins. /api/internal/* and /oauth/authorize stay under SSO.
resource "cloudflare_zero_trust_access_application" "machine" {
  for_each = toset([
    "/.well-known/terraform.json", "/oauth/token",
    "/api/v2/*", "/api/v1/admin/*", "/api/v1/ci/token-exchange",
    "/signed/*", "/internal/tf-http-backend/*", "/internal/tf-credentials/*", "/internal/executor/*",
  ])
  account_id           = local.cfg.account_id
  name                 = "${local.cfg.prefix} ${each.key}"
  type                 = "self_hosted"
  domain               = "${local.cfg.hostname}${each.key}"
  app_launcher_visible = false
  policies             = [{ id = cloudflare_zero_trust_access_policy.machine.id, precedence = 1 }]
  depends_on           = [cloudflare_zero_trust_access_application.ui]
}

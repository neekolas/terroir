# Activate only after the Worker exists. This resource also manages DNS.
resource "cloudflare_workers_custom_domain" "platform" {
  account_id = var.installation.account_id
  zone_id    = var.installation.zone_id
  service    = module.platform.bindings.WORKER_NAME
  hostname   = var.installation.hostname
  depends_on = [module.platform]

  lifecycle {
    prevent_destroy = true
  }
}

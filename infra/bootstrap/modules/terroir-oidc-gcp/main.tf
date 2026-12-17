# One isolated WIF pool for a workspace. Grant no project roles by default.
terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "~> 7.0" }
  }
}
variable "cloudflare_account_id" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9]{32}$", var.cloudflare_account_id))
    error_message = "Expected a Cloudflare account ID."
  }
}
variable "gateway_worker_id" {
  type = string
  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]+$", var.gateway_worker_id))
    error_message = "Use the production gateway Worker ID, without a worker prefix or dev suffix."
  }
}
variable "organization" { type = string }
variable "project" {
  type = string
  validation {
    condition     = trimspace(var.project) == var.project && can(regex("^[A-Za-z0-9 _-]{1,100}$", var.project))
    error_message = "Use the exact project name. Dots are reserved for spaces in gateway audiences."
  }
}
variable "workspace" { type = string }
variable "prefix" { type = string }
variable "google_project" { type = string }

locals {
  phases    = toset(["plan", "apply"])
  audiences = { for phase in local.phases : phase => "terroir:${var.organization}:${replace(var.project, " ", ".")}:${var.workspace}:${phase}" }
}

resource "google_iam_workload_identity_pool" "this" {
  project                   = var.google_project
  workload_identity_pool_id = var.prefix
}

resource "google_iam_workload_identity_pool_provider" "cloudflare" {
  project                            = var.google_project
  workload_identity_pool_id          = google_iam_workload_identity_pool.this.workload_identity_pool_id
  workload_identity_pool_provider_id = "cloudflare"
  attribute_mapping = {
    "google.subject" = "assertion.sub"
    "attribute.aud"  = "assertion.aud"
  }
  attribute_condition = "assertion.sub == 'worker:${var.gateway_worker_id}' && assertion.execution == 'deployed'"
  oidc {
    issuer_uri        = "https://oidc.cloudflare.com/accounts/${var.cloudflare_account_id}"
    allowed_audiences = values(local.audiences)
  }

  lifecycle {
    precondition {
      condition     = alltrue([for audience in local.audiences : length(audience) <= 256])
      error_message = "Shorten the organization, project or workspace name. A Google Cloud OIDC audience cannot exceed 256 characters."
    }
  }
}

resource "google_service_account" "phase" {
  for_each   = local.phases
  project    = var.google_project
  account_id = "${var.prefix}-${each.key}"
}

resource "google_service_account_iam_member" "phase" {
  for_each           = local.phases
  service_account_id = google_service_account.phase[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.this.name}/attribute.aud/${local.audiences[each.key]}"
}

output "grants" {
  value = { for phase in local.phases : phase => {
    gcp = {
      provider       = google_iam_workload_identity_pool_provider.cloudflare.name
      serviceAccount = google_service_account.phase[phase].email
    }
  } }
}

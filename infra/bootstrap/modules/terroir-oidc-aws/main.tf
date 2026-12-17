# One role per workspace and phase. The calling IAM root owns the issuer
# and registers the audiences from each workspace with that one provider.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}
variable "oidc_provider_arn" {
  description = "ARN of the shared IAM OIDC provider for this Cloudflare account."
  type        = string
  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:oidc-provider/oidc[.]cloudflare[.]com/accounts/[a-f0-9]{32}$", var.oidc_provider_arn))
    error_message = "Use the IAM provider ARN for the Cloudflare account issuer."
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

locals {
  issuer    = split("oidc-provider/", var.oidc_provider_arn)[1]
  phases    = toset(["plan", "apply"])
  audiences = { for phase in local.phases : phase => "terroir:${var.organization}:${replace(var.project, " ", ".")}:${var.workspace}:${phase}" }
}

output "audiences" {
  description = "Include these values in the shared OIDC provider's client_id_list."
  value       = values(local.audiences)
  precondition {
    condition     = alltrue([for audience in local.audiences : length(audience) <= 255])
    error_message = "Shorten the organization, project or workspace name. An AWS OIDC audience cannot exceed 255 characters."
  }
}

resource "aws_iam_role" "phase" {
  for_each = local.phases
  name     = "${var.prefix}-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = var.oidc_provider_arn }
      Condition = { StringEquals = {
        "${local.issuer}:sub" = "worker:${var.gateway_worker_id}"
        "${local.issuer}:aud" = local.audiences[each.key]
      } }
    }]
  })
}

output "grants" {
  value = { for phase in local.phases : phase => {
    aws = { roleArn = aws_iam_role.phase[phase].arn }
  } }
}

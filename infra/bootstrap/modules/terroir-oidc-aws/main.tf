# Install once per Cloudflare issuer in a dedicated AWS account. Grant AWS
# permissions separately on the output roles, scoped to each phase.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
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

locals {
  issuer    = "oidc.cloudflare.com/accounts/${var.cloudflare_account_id}"
  phases    = toset(["plan", "apply"])
  audiences = { for phase in local.phases : phase => "terroir:${var.organization}:${replace(var.project, " ", ".")}:${var.workspace}:${phase}" }
}

resource "aws_iam_openid_connect_provider" "cloudflare" {
  url            = "https://${local.issuer}"
  client_id_list = values(local.audiences)
}

resource "aws_iam_role" "phase" {
  for_each = local.phases
  name     = "${var.prefix}-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.cloudflare.arn }
      Condition = { StringEquals = {
        "${local.issuer}:sub" = "worker:${var.gateway_worker_id}"
        "${local.issuer}:aud" = local.audiences[each.key]
      } }
    }]
  })
}

output "grants" {
  value = { for phase in local.phases : "${var.workspace}/${phase}" => {
    workspace = var.workspace
    phase     = phase
    aws       = { roleArn = aws_iam_role.phase[phase].arn }
  } }
}

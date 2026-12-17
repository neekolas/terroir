# Apply from a separate administrative root. Import existing resources first.
terraform {
  required_providers {
    github = {
      source  = "integrations/github"
      version = "~> 6.0"
    }
  }
}

variable "organization" {
  type = string
}

variable "repository" {
  type = string
}

variable "reviewer_team_slug" {
  type = string
}

provider "github" {
  owner = var.organization
}

data "github_repository" "infra" {
  full_name = "${var.organization}/${var.repository}"
}

data "github_team" "reviewers" {
  slug = var.reviewer_team_slug
}

resource "github_branch_protection" "main" {
  repository_id                   = data.github_repository.infra.node_id
  pattern                         = "main"
  enforce_admins                  = true
  allows_deletions                = false
  allows_force_pushes             = false
  require_conversation_resolution = true
  required_pull_request_reviews {
    dismiss_stale_reviews           = true
    require_code_owner_reviews      = true
    required_approving_review_count = 2
    require_last_push_approval      = true
  }
}

resource "github_repository_environment" "production" {
  repository          = data.github_repository.infra.name
  environment         = "production"
  prevent_self_review = true
  reviewers {
    teams = [data.github_team.reviewers.id]
  }
  deployment_branch_policy {
    protected_branches     = true
    custom_branch_policies = false
  }
}

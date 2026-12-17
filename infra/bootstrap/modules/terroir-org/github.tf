# The only optional automation for platform-bootstrap is a merged main push
# that can queue a normal plan. Owner confirmation is always separate.
variable "bootstrap_push" {
  type = object({
    repository          = string
    repository_id       = string
    repository_owner_id = string
    workflow            = string
    environment         = string
  })
  default = null
  validation {
    condition = var.bootstrap_push == null ? true : alltrue([
      can(regex("^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$", var.bootstrap_push.repository)),
      can(regex("^[0-9]+$", var.bootstrap_push.repository_id)),
      can(regex("^[0-9]+$", var.bootstrap_push.repository_owner_id)),
      can(regex("^[a-zA-Z0-9_-]+[.]ya?ml$", var.bootstrap_push.workflow)),
      can(regex("^[a-zA-Z0-9_-]+$", var.bootstrap_push.environment)),
    ])
    error_message = "Use a literal repository, both numeric IDs, a workflow filename and an exact protected environment."
  }
}

variable "github_rules" {
  type = map(object({
    workspace            = string
    repository_pattern   = string
    repository_id        = string
    repository_owner_id  = string
    workflow_ref_pattern = string
    ref_pattern          = string
    events               = set(string)
    environment          = optional(string)
    max_permission       = string
    token_ttl_seconds    = optional(number, 900)
  }))
  default = {}
  validation {
    condition = alltrue([for name, r in var.github_rules :
      can(regex("^[A-Za-z0-9_-]{1,128}$", name)) && name != "bootstrap-main" &&
      contains(keys(var.workspaces), r.workspace) && length(r.events) > 0 &&
      contains(["read", "plan", "queue", "apply"], r.max_permission) &&
      (contains(["read", "plan"], r.max_permission) || (r.events == toset(["push"]) && r.ref_pattern == "refs/heads/main" && r.environment != null))
    ])
    error_message = "Use distinct rules on tenant workspaces. Queue and apply require a push to main and an environment."
  }
}

locals {
  bootstrap_rules = var.bootstrap_push == null ? {} : {
    bootstrap-main = {
      name                 = "bootstrap-main"
      repository_pattern   = var.bootstrap_push.repository
      repository_id        = var.bootstrap_push.repository_id
      repository_owner_id  = var.bootstrap_push.repository_owner_id
      workflow_ref_pattern = "${var.bootstrap_push.repository}/.github/workflows/${var.bootstrap_push.workflow}@refs/heads/main"
      ref_pattern          = "refs/heads/main"
      environment          = var.bootstrap_push.environment
      events               = ["push"]
      max_permission       = "queue"
      token_ttl_seconds    = 900
      workspace_id         = tfe_workspace.bootstrap.id
      project_id           = null
      enabled              = true
    }
  }
  tenant_rules = { for name, r in var.github_rules : name => merge(
    { for k, v in r : k => v if k != "workspace" },
    { name = name, workspace_id = tfe_workspace.tenant[r.workspace].id, project_id = null, enabled = true }
  ) }
}

resource "restapi_object" "github" {
  for_each          = merge(local.bootstrap_rules, local.tenant_rules)
  path              = "/api/v1/admin/github-oidc-trust-rules"
  object_id         = each.key
  create_path       = "/api/v1/admin/github-oidc-trust-rules/${each.key}"
  ignore_changes_to = ["id", "revision"]
  data              = jsonencode(each.value)
}

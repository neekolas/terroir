terraform {
  required_providers {
    restapi = { source = "Mastercard/restapi" }
  }
}

variable "workspace" {
  description = "The tfe_workspace resource this set of rules belongs to."
  type        = object({ id = string, name = string })
}

variable "rules" {
  description = "Use a workflow filename for a direct job or a full workflow_ref for a reusable job."
  # Preserve the caller's keys until validation. A typed object input
  # discards misspelled conditions before the module can report them.
  type     = any
  nullable = false

  validation {
    condition     = can(keys(var.rules))
    error_message = "Pass a map of GitHub OIDC rules keyed by a short name."
  }
}

locals {
  rules = convert(var.rules, map(object({
    repository          = string
    repository_id       = string
    repository_owner_id = string
    workflow            = optional(string)
    workflow_ref        = optional(string)
    events              = set(string)
    ref                 = string
    environment         = optional(string)
    permission          = string
    token_ttl_seconds   = optional(number, 900)
    enabled             = optional(bool, true)
  })))
  unknown_fields = {
    for key, rule in var.rules : key => setsubtract(keys(rule), keys(local.rules[key]))
  }

  # Rule IDs are unique across the installation. A short key like 'main'
  # can be reused in different workspaces, even after a workspace rename.
  ids  = { for key in keys(local.rules) : key => "${var.workspace.id}-${key}" }
  path = "/api/v1/admin/github-oidc-trust-rules"
}

resource "restapi_object" "rule" {
  for_each    = local.rules
  path        = local.path
  object_id   = local.ids[each.key]
  create_path = "${local.path}/${local.ids[each.key]}"
  # Updating an object ID in place would leave the previous workspace's
  # rule in effect. Delete the old rule before writing to a new address.
  force_new         = [local.ids[each.key]]
  ignore_changes_to = ["id", "revision"]
  data = jsonencode({
    name                 = "${var.workspace.name}/${each.key}"
    enabled              = each.value.enabled
    workspace_id         = var.workspace.id
    project_id           = null
    repository_pattern   = each.value.repository
    repository_id        = each.value.repository_id
    repository_owner_id  = each.value.repository_owner_id
    workflow_ref_pattern = each.value.workflow_ref != null ? each.value.workflow_ref : "${each.value.repository}/.github/workflows/${each.value.workflow}@${each.value.ref}"
    ref_pattern          = each.value.ref
    events               = sort(each.value.events)
    environment          = each.value.environment
    max_permission       = each.value.permission
    token_ttl_seconds    = each.value.token_ttl_seconds
  })

  lifecycle {
    precondition {
      condition     = length(local.unknown_fields[each.key]) == 0
      error_message = "Unknown GitHub OIDC fields for ${each.key} (${join(", ", local.unknown_fields[each.key])}). Check the spelling of each condition."
    }

    precondition {
      condition = (
        can(regex("^[A-Za-z0-9_-]{1,64}$", each.key)) &&
        can(regex("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$", each.value.repository)) &&
        can(regex("^[0-9]+$", each.value.repository_id)) &&
        can(regex("^[0-9]+$", each.value.repository_owner_id)) &&
        can(regex("^refs/.+", each.value.ref)) &&
        (each.value.workflow_ref == null
          ? can(regex("^[A-Za-z0-9._-]+[.]ya?ml$", each.value.workflow))
          : each.value.workflow == null && can(regex("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[.]github/workflows/[A-Za-z0-9._-]+[.]ya?ml@.+$", each.value.workflow_ref))
        )
      )
      error_message = "Use a short rule key, owner/repo, both numeric IDs, a refs/ pattern, and exactly one workflow filename or qualified workflow_ref."
    }

    precondition {
      condition = (
        length(each.value.events) > 0 && alltrue([for event in each.value.events :
          contains(["push", "workflow_dispatch", "schedule", "pull_request", "pull_request_target", "merge_group"], event)
        ]) &&
        each.value.token_ttl_seconds >= 60 && each.value.token_ttl_seconds <= 900 &&
        floor(each.value.token_ttl_seconds) == each.value.token_ttl_seconds &&
        contains(["read", "plan", "queue", "apply"], each.value.permission) &&
        (contains(["read", "plan"], each.value.permission) || (
          each.value.events == toset(["push"]) && each.value.ref == "refs/heads/main" &&
          can(regex("[^[:space:]]", each.value.environment)) &&
          (each.value.workflow_ref == null ? true : !strcontains(each.value.workflow_ref, "*"))
        ))
      )
      error_message = "Use known GitHub events, a 60–900 second lifetime and read, plan, queue or apply. Queue and apply require a main push, an exact workflow and a protected environment."
    }

    precondition {
      condition     = var.workspace.name != "platform-bootstrap" || each.value.permission == "queue"
      error_message = "Only queue is allowed for the bootstrap workspace. An owner approves the apply."
    }
  }
}

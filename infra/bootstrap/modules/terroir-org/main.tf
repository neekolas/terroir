terraform {
  required_providers {
    tfe     = { source = "hashicorp/tfe" }
    restapi = { source = "Mastercard/restapi" }
  }
}

variable "organization" { type = string }

variable "bootstrap_token" {
  type      = string
  sensitive = true
}

variable "projects" {
  type    = map(object({ description = optional(string, "") }))
  default = {}
  validation {
    # Dots are reserved for spaces in gateway audiences.
    condition = (
      length(distinct([for name in keys(var.projects) : lower(name)])) == length(var.projects) &&
      alltrue([for project in keys(var.projects) :
        !contains(["platform-bootstrap", "default project"], lower(project)) &&
        trimspace(project) == project && can(regex("^[A-Za-z0-9 _-]{1,100}$", project))
      ])
    )
    error_message = "Use distinct project names ignoring case. Default Project and platform-bootstrap are reserved."
  }
}

variable "workspaces" {
  type = map(object({
    project        = string
    directory      = optional(string, "")
    execution_mode = optional(string, "remote")
    auto_apply     = optional(bool, false)
    triggers_from  = optional(set(string), [])
    cron           = optional(string)
  }))
  default = {}
  validation {
    condition = !contains(keys(var.workspaces), "platform-bootstrap") && alltrue([
      for w in values(var.workspaces) : contains(keys(var.projects), w.project) &&
      alltrue([for source in w.triggers_from : contains(keys(var.workspaces), source)])
    ])
    error_message = "Only use declared projects and trigger sources. The bootstrap workspace is reserved and isolated."
  }
}

resource "tfe_project" "project" {
  for_each = merge(var.projects, {
    platform-bootstrap = { description = "Platform infrastructure and governance" }
  })
  organization = var.organization
  name         = each.key
  description  = each.value.description
}

resource "tfe_workspace" "bootstrap" {
  organization           = var.organization
  project_id             = tfe_project.project["platform-bootstrap"].id
  name                   = "platform-bootstrap"
  terraform_version      = "1.17.3"
  speculative_enabled    = false
  auto_apply             = false
  auto_apply_run_trigger = false
  allow_destroy_plan     = false
  lifecycle {
    prevent_destroy = true
  }
}

resource "tfe_variable" "cloudflare" {
  workspace_id = tfe_workspace.bootstrap.id
  key          = "CLOUDFLARE_API_TOKEN"
  category     = "env"
  sensitive    = true
  value_wo     = var.bootstrap_token
}

resource "tfe_workspace" "tenant" {
  for_each          = var.workspaces
  name              = each.key
  organization      = var.organization
  project_id        = tfe_project.project[each.value.project].id
  terraform_version = "1.17.3"
  working_directory = each.value.directory
}

resource "tfe_workspace_settings" "tenant" {
  for_each            = var.workspaces
  workspace_id        = tfe_workspace.tenant[each.key].id
  execution_mode      = each.value.execution_mode
  auto_apply          = each.value.auto_apply
  assessments_enabled = each.value.cron != null
  global_remote_state = false
}

resource "tfe_run_trigger" "tenant" {
  for_each = merge([for name, w in var.workspaces : {
    for source in w.triggers_from : "${source}/${name}" => { from = source, to = name }
  }]...)
  sourceable_id = tfe_workspace.tenant[each.value.from].id
  workspace_id  = tfe_workspace.tenant[each.value.to].id
}

# The settings provider writes assessments-enabled even on an unrelated edit.
# Keep a single desired value and finish its PATCH before applying the cron.
resource "restapi_object" "schedule" {
  for_each    = { for k, w in var.workspaces : k => w if w.cron != null }
  path        = "/api/v1/admin/schedules"
  object_id   = tfe_workspace_settings.tenant[each.key].workspace_id
  create_path = "/api/v1/admin/schedules/${tfe_workspace_settings.tenant[each.key].workspace_id}"
  data        = jsonencode({ enabled = true, cron = each.value.cron })
  # DELETE would also clear any independent scheduled runs.
  destroy_method = "PUT"
  destroy_data   = jsonencode({ enabled = false, cron = "0 3 * * *" })
  # Preserve automatic pauses, operational status and separate scheduled runs.
  ignore_changes_to = ["id", "name", "failures", "lastCheckedAt", "lastAttemptRunId", "driftedAt", "status", "runId", "paused", "scheduledCron", "autoApply"]
}

output "workspace_ids" {
  value = merge({ platform-bootstrap = tfe_workspace.bootstrap.id },
  { for name, workspace in tfe_workspace.tenant : name => workspace.id })
}

resource "tfe_workspace_settings" "bootstrap" {
  workspace_id        = tfe_workspace.bootstrap.id
  execution_mode      = "remote"
  global_remote_state = false
}

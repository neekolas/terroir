terraform {
  required_providers {
    tfe     = { source = "hashicorp/tfe" }
    restapi = { source = "Mastercard/restapi" }
  }
}

variable "project" {
  description = "Pass the tfe_project resource. It identifies the organization, project and audience."
  type        = object({ id = string, organization = string, name = string })

  validation {
    condition     = lower(var.project.name) != "platform-bootstrap"
    error_message = "The bootstrap project is reserved for the platform."
  }
}

variable "name" {
  type = string
  validation {
    condition     = lower(var.name) != "platform-bootstrap"
    error_message = "The bootstrap workspace is managed separately in org.tf."
  }
}

variable "directory" {
  description = "Terraform working directory relative to the uploaded root."
  type        = string
  default     = ""
}

variable "terraform_version" {
  description = "Exact Terraform release for this workspace."
  type        = string
  default     = "1.17.3"
  nullable    = false
}

variable "execution_mode" {
  type    = string
  default = "remote"
  validation {
    condition     = contains(["local", "remote"], var.execution_mode)
    error_message = "Choose local or remote execution."
  }
}

variable "auto_apply" {
  type    = bool
  default = false
}

variable "remote_state_consumer_ids" {
  description = "Workspace IDs allowed to read all current outputs, including sensitive values."
  type        = set(string)
  default     = []
  nullable    = false
}

variable "drift_cron" {
  description = "UTC cron expression for drift detection. Omit to disable."
  type        = string
  default     = null
}

variable "github_oidc" {
  description = "Workspace trust rules. The terroir-github-oidc module types and validates this input."
  type        = any
  default     = {}
  nullable    = false
}

resource "tfe_workspace" "this" {
  organization      = var.project.organization
  project_id        = var.project.id
  name              = var.name
  working_directory = var.directory
  terraform_version = var.terraform_version
}

resource "tfe_workspace_settings" "this" {
  workspace_id              = tfe_workspace.this.id
  execution_mode            = var.execution_mode
  auto_apply                = var.auto_apply
  assessments_enabled       = var.drift_cron != null
  global_remote_state       = false
  project_remote_state      = false
  remote_state_consumer_ids = var.remote_state_consumer_ids
}

# Settings rewrites assessments-enabled. Update the schedule afterwards.
resource "restapi_object" "drift" {
  count       = var.drift_cron == null ? 0 : 1
  path        = "/api/v1/admin/schedules"
  object_id   = tfe_workspace_settings.this.workspace_id
  create_path = "/api/v1/admin/schedules/${tfe_workspace_settings.this.workspace_id}"
  data        = jsonencode({ enabled = true, cron = var.drift_cron })
  # DELETE would also clear independent scheduled runs.
  destroy_method = "PUT"
  destroy_data   = jsonencode({ enabled = false, cron = "0 3 * * *" })
  # Preserve automatic pauses, operational status and separate scheduled runs.
  ignore_changes_to = ["id", "name", "failures", "lastCheckedAt", "lastAttemptRunId", "driftedAt", "status", "runId", "paused", "scheduledCron", "autoApply"]
}

module "github" {
  source    = "../terroir-github-oidc"
  workspace = tfe_workspace.this
  rules     = var.github_oidc
}

output "id" {
  value = tfe_workspace.this.id
}

output "name" {
  value = tfe_workspace.this.name
}

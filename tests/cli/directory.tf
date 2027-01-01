terraform {
  required_providers {
    tfe = {
      source  = "hashicorp/tfe"
      version = "= 0.84.0"
    }
  }
}

variable "org" { type = string }
variable "name" { type = string }
variable "pin" { type = string }
variable "mode" { type = string }
variable "marker" { default = "first" }

resource "tfe_project" "test" {
  organization = var.org
  name         = var.name
}

resource "tfe_workspace" "test" {
  organization      = var.org
  name              = var.name
  project_id        = tfe_project.test.id
  terraform_version = var.pin
}

resource "tfe_workspace_settings" "test" {
  workspace_id   = tfe_workspace.test.id
  execution_mode = var.mode
}

resource "tfe_variable" "test" {
  workspace_id = tfe_workspace.test.id
  category     = "env"
  key          = "TEST_MARKER"
  value        = var.marker
}

output "workspace" { value = tfe_workspace.test.id }
output "variable" { value = tfe_variable.test.id }

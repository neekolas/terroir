# Each entry is one explicit workspace and phase. An absent phase grants nothing.
variable "grants" {
  type = map(object({
    workspace = string
    phase     = string
    aws       = optional(object({ roleArn = string }))
    gcp       = optional(object({ provider = string, serviceAccount = string }))
  }))
  default = {}
  validation {
    condition = alltrue([for key, g in var.grants :
      key == "${g.workspace}/${g.phase}" && contains(keys(var.workspaces), g.workspace) &&
      contains(["plan", "apply"], g.phase) && (g.aws != null || g.gcp != null)
    ])
    error_message = "Key grants by tenant workspace/phase. At least one cloud target must be present."
  }
}

output "gateway_manifest" {
  value = {
    version = 1
    grants = [for g in var.grants : {
      workspaceId = tfe_workspace.tenant[g.workspace].id
      projectId   = tfe_project.project[var.workspaces[g.workspace].project].id
      phase       = g.phase
      audience    = "terroir:${var.organization}:${replace(var.workspaces[g.workspace].project, " ", ".")}:${g.workspace}:${g.phase}"
      aws         = g.aws
      gcp         = g.gcp
    }]
  }
}

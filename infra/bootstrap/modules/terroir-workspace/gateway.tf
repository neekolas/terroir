# These are outbound cloud destinations. A GitHub rule never implies a grant.
variable "cloud_grants" {
  type = map(object({
    aws = optional(object({ roleArn = string }))
    gcp = optional(object({ provider = string, serviceAccount = string }))
  }))
  default = {}
  validation {
    condition = alltrue([for phase, grant in var.cloud_grants :
      contains(["plan", "apply"], phase) && (grant.aws != null || grant.gcp != null)
    ])
    error_message = "Use plan or apply and supply at least one cloud destination for each phase."
  }
}

output "gateway_grants" {
  value = [for phase, grant in var.cloud_grants : {
    workspaceId = tfe_workspace.this.id
    projectId   = var.project.id
    phase       = phase
    audience    = "terroir:${var.project.organization}:${replace(var.project.name, " ", ".")}:${var.name}:${phase}"
    aws         = grant.aws
    gcp         = grant.gcp
  }]
}

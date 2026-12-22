# The owner CLI deploys this intent after the bootstrap state is finalized.
# The runner never receives Worker deployment credentials.
variable "release" {
  type     = string
  nullable = false

  validation {
    condition     = can(regex("^[0-9]+[.][0-9]+[.][0-9]+(-prerelease-[0-9a-f]{7,40})?$", var.release))
    error_message = "Use the exact Terroir release from local.terroir_version."
  }
}

variable "grants" {
  description = "Workspace gateway_grants in deterministic order. An empty list grants no cloud access."
  type = list(object({
    workspaceId = string
    projectId   = string
    phase       = string
    audience    = string
    aws         = optional(object({ roleArn = string }))
    gcp         = optional(object({ provider = string, serviceAccount = string }))
  }))
  nullable = false

  validation {
    condition = alltrue([for g in var.grants : try(
      can(regex("^ws-[a-zA-Z0-9_-]+$", g.workspaceId)) &&
      can(regex("^prj-[a-zA-Z0-9_-]+$", g.projectId)) &&
      contains(["plan", "apply"], g.phase) &&
      can(regex("^terroir:[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+(:[a-zA-Z0-9_.-]+)?:(plan|apply)$", g.audience)) &&
      endswith(g.audience, ":${g.phase}") &&
      length(g.audience) <= (g.aws == null ? 256 : 255),
    false)])
    error_message = "Each grant needs a workspace ID, project ID and a Terroir audience ending in its plan or apply phase. Limit audiences to 255 characters for AWS and 256 for Google Cloud."
  }

  validation {
    condition = length(distinct([for g in var.grants :
      try("${g.workspaceId}:${g.phase}", null)
    ])) == length(var.grants)
    error_message = "Declare each workspace and phase once. Place AWS and Google Cloud targets in the same grant."
  }

  validation {
    condition = alltrue([for g in var.grants : try(
      (g.aws != null || g.gcp != null) &&
      (g.aws == null || can(regex("^arn:aws:iam::[0-9]{12}:role/[a-zA-Z0-9_+=,.@/-]+$", g.aws.roleArn))) &&
      (g.gcp == null || (
        can(regex("^projects/[0-9]+/locations/global/workloadIdentityPools/[a-z0-9-]+/providers/[a-z0-9-]+$", g.gcp.provider)) &&
        can(regex("^[a-z][a-z0-9-]+@[a-z][a-z0-9-]+[.]iam[.]gserviceaccount[.]com$", g.gcp.serviceAccount))
      )),
    false)])
    error_message = "Supply a valid AWS IAM role ARN, Google Cloud workload identity provider and service account, or both."
  }
}

output "release" {
  value = var.release
}

# The manifest schema has its own version independent of the software release.
output "manifest" {
  value = {
    version = 1
    grants  = var.grants
  }
}

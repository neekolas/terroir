# Edit after the domain is ready. Each key is a workspace name.
# Declare projects and teams here or in other files beside org.tf.
locals {
  # Configure only after cutover and a clean owner run.
  bootstrap_github = {
    # main = {
    #   repository          = "acme/platform"
    #   repository_id       = "12345"
    #   repository_owner_id = "67890"
    #   workflow            = "platform.yml"
    #   events              = ["push"]
    #   ref                 = "refs/heads/main"
    #   environment         = "production"
    #   permission          = "queue"
    # }
  }

  # Producer workspace name => list of consumer workspace IDs.
  workspace_consumers = {}

  workspaces = {}
}

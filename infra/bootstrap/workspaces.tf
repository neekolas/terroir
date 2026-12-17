# After the domain is ready, add a tfe_workspace and tfe_workspace_settings per workspace.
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

  # Include only approved workspace grants, for example module.api_prod_grants.gateway_grants.
  gateway_grants = []
}

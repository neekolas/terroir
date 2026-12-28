import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeRoot } from "../release/package-runtime.ts";
import type { Installation } from "./scaffold.ts";

const read = (path: string) => readFileSync(join(runtimeRoot(), "infra", path), "utf8");
const bundled = (path: string) => read("bootstrap/" + path);

export function starter() {
  return `resource "tfe_project" "apps" {
  organization = tfe_organization.this.name
  name         = "apps"
}

module "api_dev" {
  source  = "./modules/terroir-workspace"
  project = tfe_project.apps
  name    = "api-dev"
  # The workflow uploads plans/api as the root.
}

# Optional second workspace. Upload plans/api-prod from its own workflow.
# module "api_prod" {
#   source  = "./modules/terroir-workspace"
#   project = tfe_project.apps
#   name    = "api-prod"
# }

locals {
  # Replace the examples with the protected platform repository's IDs.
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

  gateway_grants = []
}
`;
}

// These files are the complete set that refresh can replace. Keep the
// infrastructure module and provider out of the customer organization root.
export const modules = [
  "terroir-workspace/main.tf",
  "terroir-workspace/gateway.tf",
  "terroir-workspace-grants/main.tf",
  "terroir-cloud-grant-gateway/main.tf",
  "terroir-github-oidc/main.tf",
].map((name) => "modules/" + name);

export const generated = [
  "backend.tf",
  "org.tf",
  "release.tf",
  ".terraform.lock.hcl",
  ".terraformignore",
  ...modules,
];

export function templates(config: Installation, version: string) {
  const files: Record<string, string> = {
    "backend.tf": `terraform {
  cloud {
    hostname     = "${config.hostname}"
    organization = "${config.organization}"
    workspaces {
      name = "platform-bootstrap"
    }
  }
}
`,
    "release.tf": `# Managed by terroir upgrade.
locals {
  terroir_version = "${version}"
}
`,
    ".terraformignore":
      bundled(".terraformignore").replace("!installation.auto.tfvars\n", "") +
      "terroir.json\nterroir.lock.json\nAGENTS.md\n.terroir/\n",
    ".terraform.lock.hcl": bundled(".terraform.lock.hcl").replace(
      /provider "registry\.terraform\.io\/cloudflare\/cloudflare" \{[^}]*\}\s*/,
      "",
    ),
    "org.tf": `# Managed by Terroir. Add organization resources in workspaces.tf or other files.
terraform {
  required_version = "= 1.17.3"
  required_providers {
    tfe     = { source = "hashicorp/tfe", version = "= 0.84.0" }
    restapi = { source = "Mastercard/restapi", version = "= 2.0.1" }
  }
}

locals {
  hostname     = "${config.hostname}"
  organization = "${config.organization}"
  owner_email  = "${config.owner}"
}

variable "management_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

provider "tfe" {
  hostname = local.hostname
  token    = var.management_token
}

provider "restapi" {
  uri                  = "https://\${local.hostname}"
  headers              = { Authorization = "Bearer \${var.management_token}" }
  create_method        = "PUT"
  write_returns_object = true
}

import {
  to = tfe_organization.this
  id = local.organization
}

resource "tfe_organization" "this" {
  name  = local.organization
  email = local.owner_email

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      collaborator_auth_policy,
      allow_force_delete_workspaces,
      speculative_plan_management_enabled,
    ]
  }
}

# Terroir owns the reserved workspace that executes this configuration.
data "tfe_workspace" "bootstrap" {
  organization = local.organization
  name         = "platform-bootstrap"
}

module "bootstrap_github" {
  source    = "./modules/terroir-github-oidc"
  workspace = data.tfe_workspace.bootstrap
  rules     = local.bootstrap_github
}

output "bootstrap_workspace_id" {
  value = data.tfe_workspace.bootstrap.id
}

module "cloud_grant_gateway" {
  source  = "./modules/terroir-cloud-grant-gateway"
  release = local.terroir_version
  grants  = local.gateway_grants
}

output "terroir_version" {
  value = module.cloud_grant_gateway.release
}

output "gateway_manifest" {
  value = module.cloud_grant_gateway.manifest
}
`,
  };
  for (const file of modules) files[file] = bundled(file);
  return files;
}

export function gitignore() {
  return (
    bundled(".gitignore").replace("!installation.auto.tfvars\n", "") + "*.pem\n*.key\n.terroir/\n"
  );
}

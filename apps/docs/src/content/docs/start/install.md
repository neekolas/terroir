---
title: Install on Cloudflare
description: Create an organization from a Terraform starter and deploy Terroir to your own account.
---

Choose a starter, edit your workspaces and deploy. Terraform runs inside Terroir from the first plan. You can commit the generated project to a private repository and manage it from another machine.

Use Node.js 24.22.1 or later and a [prepared Cloudflare account](/reference/setup/). Terroir uses your account's `workers.dev` subdomain by default. You can get started without buying a domain or managing DNS.

:::note[Release candidate]
Use the same exact [published CLI version](/reference/cli/) for every setup command. For a prerelease, include the full `-prerelease-…` suffix from the [release](https://github.com/neekolas/terroir/releases). Start with a test account while [live checks](/reference/compatibility/#what-still-needs-a-live-check) are pending. You can also [install from source](/start/source/) or [give an agent setup instructions](/start/agents/).
:::

## 1. Choose a starting point

Have your Cloudflare account ID and a [temporary API token](/reference/setup/#authorize-deployment) ready. For a [custom domain](/reference/setup/#choose-a-hostname), add `--hostname tf.example.org` to the command. This keeps `init` offline. Upgrades keep the original address.

```sh
npx @terroir-infra/cli@0.0.1 init ./platform
```

Enter the account ID when prompted, then choose an organization name and the first owner's email. Only this owner can sign in initially.

- **Starter** — Choose `workspace` for one project and workspace, `empty` to write your own resources or `small-org` for a [small organization](/start/organization/) with teams, permissions and shared variables.
- **Recovery** — The default, `cloudflare-only`, keeps the only key in Cloudflare Secrets Store. **Losing it makes encrypted state unrecoverable.** For a permanent installation, keep an independent copy with `infisical`, `external` or [`file`](/reference/setup/#recovery-file). [Compare vaults](/reference/setup/#choose-a-recovery-vault).

For `workers.dev`, enter the token at the hidden prompt. The CLI reads your existing subdomain and generates a hostname such as `terroir-a1b2c3d4e5f6-control-plane.acme.workers.dev`. This writes local files and makes no changes to Cloudflare.

## 2. Describe your organization

Keep the starter as written or edit `platform/workspaces.tf`. For example, this project has one workspace for the Terraform configuration in `api/dev`. To add production, copy the module block and change its label, name and directory.

```hcl
resource "tfe_project" "apps" {
  organization = tfe_organization.this.name
  name         = "apps"
}

module "api_dev" {
  source    = "./modules/terroir-workspace"
  project   = tfe_project.apps
  name      = "api-dev"
  directory = "api/dev"
}
```

## 3. Deploy and sign in

```sh
npx @terroir-infra/cli@0.0.1 install ./platform
```

1. Supply a [temporary Cloudflare token](/reference/setup/#authorize-deployment) at the hidden prompt. Review the account, hostname, owner and proposed resources. Confirm the deployment. If you chose a second vault, authorize it when asked.
2. The installer sets up storage, deploys Terroir and checks the hostname. Revoke the temporary token at Cloudflare once deployment finishes.
3. Open the sign-in link as the owner. Check the organization and approve the first Terraform plan. The installer checks that a second run has no changes.

Open the hostname recorded in `platform/terroir.json`. Use that same hostname for `terraform login`, Terraform configurations and GitHub Actions. The `platform-bootstrap` workspace holds the organization's Terraform state and run history. Commit the generated directory to a private repository. Protect the branch before [connecting GitHub](/runs/github/#platform-bootstrap).

**Interrupted?** Keep the same project and CLI version. Inspect `npx @terroir-infra/cli@0.0.1 status ./platform --json` and resume with the same `install` command. If a write is uncertain, [check the original attempt](/operations/recovery/) before retrying. For installations with a `.private` sibling, follow the [legacy procedure](/operations/legacy/).

Next, [add teams and workspaces](/start/organization/) or [configure GitHub Actions](/runs/github/).

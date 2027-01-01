---
title: Install on Cloudflare
description: Deploy Terroir in your Cloudflare account and manage the organization from a private GitHub repository.
---

Terroir runs your organization’s Terraform in a workspace called `platform-bootstrap` from the first plan. Keep the platform and service configurations in a [private repository](/reference/repository/). Give each Terraform root [its own deployment workflow](/start/layout/).

For [stronger isolation](/start/why/#keep-terroir-in-a-separate-account), dedicate a Cloudflare account to Terroir and manage resources in separate accounts.

You’ll need Node.js @@NODE@@ or later, pnpm @@PNPM@@, a [prepared Cloudflare account](/reference/setup/) and an owner who can sign in through Access. These commands require [Terroir @@RELEASE@@ on npm](/reference/cli/). Keep the full version, including any prerelease suffix, for all setup commands. Use a test account until the [live checks](/reference/compatibility/#what-still-needs-a-live-check) are complete.

**Cloudflare Zero Trust is required before setup.** [Configure login](/start/login/) or reuse an existing provider. Set `CLOUDFLARE_ACCOUNT_ID` and `IDP_ID` to the public Cloudflare IDs. Check the team and have the owner test sign-in before initialization.

Have a [temporary API token](/reference/setup/#authorize-deployment) ready. Enter it at the hidden prompt for each command that needs it.

```sh
npx @@CLI@@ check-login --account "$CLOUDFLARE_ACCOUNT_ID" --idp "$IDP_ID"
```

## 1. Choose a starting point

Terroir uses your account’s [`workers.dev` subdomain](/reference/setup/#choose-a-hostname) by default. You can get started without buying a domain or managing DNS. For a custom domain, replace `--account "$CLOUDFLARE_ACCOUNT_ID"` with `--hostname tf.example.org` in `init`. This keeps `init` offline. Upgrades keep the original address.

From the root of your private GitHub repository, replace the organization and first owner below. Use a new `plans/terroir` directory.

```sh
mkdir -p -m 700 ~/.terroir
npx @@CLI@@ init ./plans/terroir \
  --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" \
  --recovery file
```

For `workers.dev`, `init` reads the existing subdomain and generates a hostname such as `terroir-a1b2c3d4e5f6-control-plane.acme.workers.dev`. It writes local files and makes no changes to Cloudflare.

During installation, the CLI saves a **plaintext recovery key** in `~/.terroir/` under the bootstrap workspace ID. Use encrypted storage outside Git and keep a protected backup. [Other recovery options](/reference/setup/#choose-a-recovery-vault) include Infisical and an external vault. Omitting the recovery choice in unattended setup leaves the only key in Cloudflare.

## 2. Set up the organization and GitHub trust

Open `plans/terroir/workspaces.tf`. It creates the `apps` project and an `api-dev` workspace. Its [service workflow](/start/layout/) will upload `plans/api` as the Terraform root. The commented examples show how to add production and connect GitHub.

If you plan to [import from HCP Terraform or Terraform Enterprise](/start/import/), choose starter names that avoid conflicts with the source. [Check state file sizes](/start/import/#large-state-files) before deploying.

[Protect the repository](/reference/repository/) and [fill in the GitHub rule](/start/github/#configure-trust-during-installation) before the first plan. This lets the owner review the trust grant with the initial resources. Prepare the workflow now and merge it only after installation succeeds.

## 3. Deploy and sign in

```sh
npx @@CLI@@ install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir
```

1. Enter a [temporary Cloudflare token](/reference/setup/#authorize-deployment) at the hidden prompt. Review the account, hostname, owner, recovery filename and resources. Confirm the deployment.
2. After deployment, revoke the temporary token. Open the sign-in link as the owner. Review the first plan, including the repository IDs and permissions, and approve it. The installer verifies a second run has no changes.
3. Commit the updated project, including its lock files, to the private repository. Keep the key outside Git.

Open the hostname recorded in `plans/terroir/terroir.json`. Use it for `terraform login`, Terraform configurations and GitHub Actions.

**Interrupted?** Check `npx @@CLI@@ status ./plans/terroir --json` and resume with the same project, release and folder. If a write is uncertain, [check the original attempt](/operations/recovery/) before retrying. For a `.private` sibling, follow the [legacy procedure](/operations/legacy/).

Next, [enable GitHub Actions on merges to main](/start/github/).

## Copy to your agent

```text
I would like to set up Terroir to manage my Terraform configurations in my Cloudflare account.
Read @@MANUAL@@ and follow Install on Cloudflare, Platform repository and Deploy from GitHub Actions.
Ask me for the Cloudflare account, organization name,
owner email, identity provider and private GitHub repository.
Use the existing workers.dev subdomain unless I choose a custom domain.
Recommend a dedicated Cloudflare account for Terroir and OIDC federation for AWS and Google Cloud.
Check Node.js and GitHub access. If needed, prompt me to sign in with
cf auth login and gh auth login. Confirm the selected account with me.
For setup, ask me to supply a temporary Cloudflare API token privately.
Never ask for secrets in chat. Confirm durable encrypted storage for ~/.terroir.
Use @@CLI@@ from npm. Read instructions --json.
Resume existing files with status. For a new setup, follow Configuring login.
Before init, use a host-injected token to run check-login --account ID --json.
If needed, repeat with --idp ID. Require exit 0 and phase login-configured.
Confirm the team, provider and my successful sign-in test with me.
Stop if any check fails. Leave Zero Trust and MFA settings unchanged.
Pass --account ID and the verified --idp ID to init and use file recovery.
For a custom domain, verify the zone and replace --account ID with --hostname HOST in init.
Use plans/terroir and a separate workflow for each service under plans/.
Prepare main branch protection, the production environment and queue-only
OIDC trust for this repository’s platform.yml in the first plan.
Write the workflow for merges to main that change plans/terroir or its workflow. Show me the diff and dry-run digest.
Wait for approval before deployment. Leave sign-in and plan approval to me.
Keep the workflow inactive until verification succeeds. Remind me to revoke
the token, back up the key and review the workflow before merging.
```

See [agent handoff and interrupted sessions](/start/agents/) for the individual commands. The [documentation index](/llms.txt) covers the full manual.

## Install from source

Contributors building their own release can [run the installer from a checkout](/start/source/). Keep the checkout separate from the platform repository.

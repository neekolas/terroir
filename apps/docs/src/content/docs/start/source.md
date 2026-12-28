---
title: Install from source
description: Run the installer from a reviewed checkout and build the service with the pinned toolchain.
---

Use this path if you want to build Terroir yourself. The [published CLI](/start/install/) is the shortest path for a released version.

## Prepare a checkout

Use Git, Node.js @@NODE@@, pnpm @@PNPM@@ and Docker Buildx with Linux amd64 and OCI export support. Choose a reviewed commit and replace `COMMIT_SHA` below. Use a clean checkout separate from the platform Terraform project.

```sh
git clone https://github.com/neekolas/terroir.git
git -C terroir checkout --detach COMMIT_SHA
pnpm --dir terroir install --frozen-lockfile
```

Review the source and dependencies before granting deployment access. Keep the checkout at that revision through setup. The project records the source identity and hashes. A changed checkout can produce different deployment bytes even if `VERSION` is unchanged.

## Use the local CLI

[Configure and test Zero Trust login](/start/login/) before initialization. Use the checked-out CLI for all commands. By default, `init` reads your existing `workers.dev` subdomain with a temporary Cloudflare token. To run `init` offline for your own domain, replace its `--account` argument with `--hostname tf.example.org`.

```sh
node terroir/apps/cli/src/cli.ts check-login --account "$CLOUDFLARE_ACCOUNT_ID" --idp "$IDP_ID"
node terroir/apps/cli/src/cli.ts init ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" --recovery file
```

Follow the [same account and vault setup](/reference/setup/). Edit `plans/terroir/workspaces.tf` before deploying.

```sh
mkdir -p -m 700 ~/.terroir
node terroir/apps/cli/src/cli.ts install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir
```

Review the deployment and approve the first plan in Terroir. Commit the generated project separately. For a retry or an ordinary organization change, use that same reviewed checkout. Keep source installs on the source path and published installations on their pinned release.

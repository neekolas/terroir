---
title: Install on Cloudflare
description: Create a local Terraform root, protect the recovery key, deploy Terroir behind Access and provision the bootstrap workspace.
---

Install one organization on an unused hostname. Terraform keeps state on the operator's machine until you [migrate bootstrap state](/start/migrate/).

:::caution[Use a test installation first]
These commands require a [published CLI release](/reference/cli/). [Check the remaining validation work](/reference/compatibility/) before moving production state. For a disposable demo, [try Terroir locally](/start/local/).
:::

## 1. Prepare the account and operator

- Use an account with Workers, Workflows, Containers, D1, R2, Secrets Store, Zero Trust and a zone you administer. Check that no DNS record, route, Access application or resource name conflicts with your hostname and prefix.
- Configure an Access identity provider. Confirm the intended owner controls the email address and the provider reports MFA. The default policy admits only that owner. Set `email_domain` only if everyone in that domain may sign in. Keep independent Cloudflare administrator access for recovery.
- Use one operator, encrypted storage, Node 24.22.1 or later, pnpm 10.33.4, Terraform 1.17.3, `tar` and Docker with Linux amd64 support. Deployment needs access to the npm registry for pinned build tools and `ghcr.io` for the runner image.

## 2. Create the local root and escrow the key

Pick two unused sibling paths outside Git repositories and synced folders. Use one pinned CLI version throughout setup.

To pin the release signing key independently, get the maintainer’s trusted Ed25519 public key in PEM format through a separate channel. Set `TERROIR_RELEASE_KEY_FILE` to its absolute path before `init`. Without that pin, you trust the key in the first package. You can also [verify the package offline](https://github.com/neekolas/terroir/blob/main/docs/release.md#verify-and-recover) before running any of its code. Keep the resulting `$platform.private/release.json` with the other private receipts. This public key verifies releases. The recovery seed below protects your state.

```sh
npx @terroir-infra/cli@0.0.1 --version
umask 077
platform="$HOME/platform-infra"
npx @terroir-infra/cli@0.0.1 init "$platform"
npx @terroir-infra/cli@0.0.1 status "$platform"
```

Expect `prepared`. The installer copies the [Terraform template](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md) into `$platform`. Its sibling `$platform.private` holds credentials, receipts and staged configuration. Keep that directory private to the operator. Leave the version in `release.tf` and the bundled modules as generated.

Escrow `$platform.private/pq-seed` in an independent offline vault. Record the printed **public key SHA-256** separately. Keep the seed out of Terraform, Git, logs and command arguments. Set `PRIVATE_DIR` to the encrypted directory containing a test copy restored from escrow. Verify its fingerprint before continuing.

```sh
npx @terroir-infra/cli@0.0.1 fingerprint --pq-seed-file "$PRIVATE_DIR/pq-seed"
```

## 3. Pin the installation identity

Edit `$platform/installation.auto.tfvars`. Use only nonsecret values. Review the account and zone IDs, prefix, hostname, organization, owner email, Access team domain, identity provider ID and optional `existing_store_id`.

The first apply pins these values in `terraform_data.installation_identity`. A later replacement fails with **Instance cannot be destroyed**. Restore the original inputs and keep the guard. There is no in-place owner rotation. Changing the owner's identity provider subject can also block sign-in. See [ownership transfer](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#hand-over-ownership).

Supply a temporary operator `CLOUDFLARE_API_TOKEN` through the environment. It needs account token management, Access applications and policies, D1, R2, Secrets Store, Workers scripts, Containers and custom domain access in the chosen zone. Review each interactive plan before approving.

```sh
npx @terroir-infra/cli@0.0.1 infra "$platform"
```

Expect `provisioned`. Storage, Access policies and the infrastructure token exist before the public route opens.

:::caution[Bootstrap plans can write to Cloudflare]
The generated Cloudflare account token lives in Terraform state. Even a plan can read and use it before approval. Restrict code, provider, archive and state access to infrastructure administrators. Keep account token administration and release credentials outside the runner.
:::

## 4. Seed, deploy and test Access

Keep Worker settings unchanged from seed through migration. The upload limit defaults to 95 MiB per request. Verify the zone limit and all proxies before raising it. Substitute the saved public fingerprint for `PUBLIC_SHA256`. Run one step at a time.

```sh
npx @terroir-infra/cli@0.0.1 seed "$platform" PUBLIC_SHA256
npx @terroir-infra/cli@0.0.1 deploy "$platform"
npx @terroir-infra/cli@0.0.1 domain "$platform"
```

`seed` requires a clean infrastructure plan and unused Worker names. It creates the secret once. `deploy` builds the UI, migrates D1 and deploys the private gateway, control plane and runner. The Terroir setup credential lasts two hours. `domain` attaches the hostname, creates DNS through Cloudflare and runs the public checks.

From outside the zone, repeat the checks after DNS propagates.

```sh
npx @terroir-infra/cli@0.0.1 probe "$platform"
```

Confirm discovery and ping succeed, an invalid bearer gets HTTP 401 and anonymous browser, OAuth consent, browser API and WebSocket requests redirect to Access. Sign in as the owner. In the browser network panel, verify `/ws/org` upgrades with HTTP 101. Check that fallback hosts and previews are disabled. Preserve the [specific machine routes](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/modules/terroir-cloudflare/access.tf). Never bypass Access for all of `/api/*`.

## 5. Configure the organization and revoke setup access

Review `$platform.private/org.tf`. Leave it in place for the installer. To include the [small organization example](/start/organization/), replace the default `$platform/workspaces.tf` with the example now. Leave automated trust off through the initial state transfer.

```sh
npx @terroir-infra/cli@0.0.1 org "$platform"
```

Check the plan before approving. Expect one import for the installed organization and four creates, or 19 creates with the example. Stop on unexpected changes or deletions.

Expect `applied`. The installer creates the `platform-bootstrap` project and workspace, sets the sensitive `CLOUDFLARE_API_TOKEN` variable, records the local state digest and revokes the Terroir setup credential. Revoke the **temporary operator token** at Cloudflare, then unset it.

```sh
unset CLOUDFLARE_API_TOKEN
```

Keep all other writers stopped. Continue to [migrate bootstrap state](/start/migrate/).

## If setup stops

Run `npx @terroir-infra/cli@0.0.1 status "$platform"`. During initial setup it reports local evidence.

If Terraform asks for an owner login during setup recovery, note the **Terraform CLI** label on the consent page. Keep it through cutover so you can [revoke that login](/operations/recovery/#revoke-the-isolated-login) when finished.

- If the infrastructure token is inactive or missing its one-time value, follow the [replacement procedure for your phase](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#replace-an-infrastructure-token). Importing token metadata cannot recover the value. At `applied`, keep the original state unchanged, [migrate and verify it](/start/migrate/#3-verify-before-any-other-write), then repair the managed installation before a remote run.
- For `seed.pending` or `worker.pending.json`, keep the route closed. [Reconcile the original operation](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#recover-an-interrupted-setup) before retrying. Never replace the seed or issue another setup credential to clear an error.
- To end setup access after attaching the domain, run `npx @terroir-infra/cli@0.0.1 revoke "$platform"` as the owner.
- If the setup credential has less than five minutes left or an organization apply stopped midway, reconcile live resources with local state. Before migration, use `npx @terroir-infra/cli@0.0.1 org-owner "$platform"` with the operator token and owner login. If `applied` is recorded and only the revocation reply was lost, cutover confirms revocation again.

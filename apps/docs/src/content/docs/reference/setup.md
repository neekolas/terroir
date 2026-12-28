---
title: Installation access and recovery keys
description: Prepare a Cloudflare account, choose a vault and understand which credentials the installer uses.
---

## Prepare the account

Prefer a [dedicated Cloudflare account](/start/why/#keep-terroir-in-a-separate-account) for the service. Choose an account with Workers, Workflows, Containers, D1, R2 and Secrets Store enabled.

**Cloudflare Zero Trust is required.** [Configure login](/start/login/), check the team and test the owner's provider before running `init`. Confirm the first owner controls the email address and keep independent administrator access to the account.

## Choose a hostname

- **Default** — [Set up the account's `workers.dev` subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) before running `init`. The CLI reads it using the account ID and a temporary API token. It generates a unique hostname for the installation. No zone or DNS permissions are needed.
- **Custom domain** — Choose an unused hostname in an active zone you administer in that account. Avoid overlapping DNS entries, Worker routes and Access applications. Run `init ./plans/terroir --hostname tf.example.org` with your hostname. This step works offline. The CLI [attaches the hostname](https://developers.cloudflare.com/api/workers/domains/methods/update/) during `install`.

[Cloudflare recommends a custom domain for production](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). On `workers.dev`, Browser Integrity Check can block some automated clients before they reach Terroir. You cannot turn it off. [Live verification of Terroir on `workers.dev` is pending](/reference/compatibility/#what-still-needs-a-live-check).

Keep the chosen hostname for the life of the installation. The CLI does not switch hostnames on upgrade. Avoid renaming an account subdomain that an installation uses.

## Authorize deployment

[Create a temporary API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) with a short expiry and restrict it to the installation account. Add the zone permissions only for a custom domain and limit them to its zone. Both rows together were enough for a [hosted installation with a custom domain](/reference/compatibility/#what-ran-on-cloudflare).

| Scope | Read | Edit |
| --- | --- | --- |
| Account | Access organizations, identity providers and groups | Access apps and policies, D1, Workers R2 Storage, Workers Scripts, Containers, Secrets Store |
| Zone (custom domain only) | Zone, DNS, Workers Routes | — |

[Binding a secret to a Worker requires Secrets Store Edit](https://developers.cloudflare.com/secrets-store/access-control/). The CLI never needs to administer your account tokens.

Use the hidden prompt or inject `CLOUDFLARE_API_TOKEN` through a trusted environment. For `workers.dev`, supply a token to both `init` and `install`. The CLI never saves it. Check the selected account and identity provider before confirming. The account must match the one used for `workers.dev` at initialization. If you omitted `--idp` at initialization, you can select the provider with `install --idp ID`. Revoke the temporary token at Cloudflare after deployment, including after an interrupted deployment. Closing the shell only ends your local session.

## Require MFA

New projects set `"mfa": "optional"` in `terroir.json`. Access then admits the owner through the selected identity provider, and it is up to that provider whether it asks for a second factor. **With emailed codes, anyone who can read the owner's email can sign in** and reach your state and secrets. The installer uses emailed codes only if the account has no other provider or you select them with `--idp ID`.

To admit only sign-ins with MFA, choose `required` when you create the project, or change the line before you run `install`.

```sh
npx @@CLI@@ init ./plans/terroir --mfa required
```

### What counts as MFA

With `required`, Access checks what the identity provider reports about the sign-in. Turning on MFA at a provider that does not report it is not enough. The person is refused even after using a second factor.

| Identity provider | Can satisfy `required` |
| --- | --- |
| Okta, Microsoft Entra ID | Yes, if the person used MFA to sign in |
| Generic OIDC, generic SAML 2.0 | Yes, if the provider sends the authentication method `mfa` |
| Cloudflare account | No. In our test on 23 December 2026, Access refused an account with two-factor turned on, because the sign-in did not report it |
| Emailed codes (one-time PIN) | No |
| GitHub, Google and any other type | No |

The list of providers comes from [Cloudflare's documentation](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/#identity-provider-based-mfa). The installer stops if you require MFA and the provider is not in it. It cannot check what an OIDC or SAML provider sends, so use **Test** beside the provider in Zero Trust and look for `mfa` in the `amr` values.

The second factor itself can be an authenticator app, a security key or anything else the provider accepts, as long as it reports `mfa`. The rule looks for that value, so a provider should not send only a specific method such as `otp` or `hwk`.

### Ask for a second factor with any provider

Access can also [ask for a second factor itself](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/), whichever provider you use. It accepts authenticator apps, security keys and biometrics. Keep `"mfa": "optional"` and have the administrator review this option for the Terroir application. We have not tested this with Terroir yet.

### Change the setting later

After installation, edit `mfa` in `terroir.json` and the members policy in Access together. For `required`, the policy requires the authentication method `mfa`. For `optional`, it requires nothing. Upgrades stop while the two differ. The identity provider stays the one you installed with, so check that it can satisfy `required` first. A project without an `mfa` line counts as `required`.

## Choose a recovery vault

The installer creates a random recovery key once. Terroir uses it to unlock the keys for your encrypted state. An independent copy lets you [recover](/operations/backup/) if the service is unavailable. Restrict that copy to recovery administrators and store the credentials for reading your state bucket separately.

Cloudflare Secrets Store holds the key used by the running service in every mode. The installer [reuses the account's store](https://developers.cloudflare.com/secrets-store/manage-secrets/) and gives the installation its own secret names. A separate secret signs temporary download links. Replacing that secret invalidates links. It cannot recover state.

### Cloudflare only

`cloudflare-only` is the default for both interactive and unattended setup. No second vault or local key file is required. The [management interface hides the saved value](https://developers.cloudflare.com/secrets-store/integrations/workers/). **Losing the only key makes existing state unrecoverable.** For independent recovery, choose one of the following options at initialization.

### Infisical

Choose `infisical`. Supply a project ID, environment slug (default `prod`) and an existing folder (default `/`). Use a scoped `INFISICAL_TOKEN` or the hidden prompt. For EU or self-hosted installations, set `INFISICAL_API_URL` to the trusted HTTPS origin.

The CLI [creates](https://infisical.com/docs/api-reference/endpoints/secrets/create) and [reads back](https://infisical.com/docs/api-reference/endpoints/secrets/read) a shared secret named `TERROIR_<ID>_SEED_V1`. The ID comes from your installation and uses uppercase letters. Preserve version 1. The service runs without Infisical credentials.

### Existing vault

Choose `external`. Set `TERROIR_VAULT_HELPER` to an absolute path to a trusted executable outside the project. Select it independently of any code in the repository. Provision its access through the host. The CLI calls it directly with two arguments. The helper receives `PATH`, `HOME` and `TERROIR_VAULT_*` variables. It has 30 seconds per request.

| Arguments | Behavior |
| --- | --- |
| `create TERROIR_<ID>_SEED_V1` | Read a single Base64 seed line from standard input. Create once. Fail if it already exists. |
| `read TERROIR_<ID>_SEED_V1` | Return the original Base64 seed on standard output. Only the CLI should read this stream. |

On read, return exit code 3 only for an absent key. Other nonzero results stop setup. Exit zero only on success. Keep secrets out of logs, files, arguments and diagnostics. Never test the read command in an interactive terminal.

### Recovery file

Choose `file` to save the **plaintext recovery key** to a location you control. Use encrypted storage outside the project, preferably on a separate device. Limit access to recovery administrators. Keep a protected backup separate from the state bucket credentials.

```sh
mkdir -p -m 700 ~/.terroir
npx @@CLI@@ init ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" --recovery file
npx @@CLI@@ install ./plans/terroir --recovery-dir ~/.terroir
```

Choose an existing folder outside the project that other users cannot write to. The CLI generates `<bootstrap-workspace-id>.key`, creates it with mode `0600` and verifies its fingerprint before uploading the runtime key. It never overwrites an existing file. The key covers the whole installation. The folder stays local.

Use the same folder for preview, deployment and retries. Ordinary runs and upgrades need no key file. For [offline recovery](/operations/backup/#recover-offline-from-r2), pass `--recovery-dir DIR` to `pull-state` and preserve the generated filename, even when recovering another workspace. For installations made by a CLI that accepted an explicit filename, use the original CLI and original file for recovery.

## What stays on the machine

The generated root contains Terraform configuration, provider and release locks, nonsecret deployment identifiers and vault references. Review it before committing. Keep tokens, secrets, state, backups and plan files out. The CLI uses credentials in memory during setup. Only the explicit `file` option writes the recovery key to disk. Your browser, credential manager and shell have separate session lifetimes. Ordinary `terraform login` in application repositories may still save a local credential.

To inspect the published bytes, see [release checks](/reference/cli/#check-a-download). For access after installation, see [trust boundaries](/reference/trust/).

## Retire an installation

Use the matching release from the repository root. Supply a temporary Cloudflare token to inspect the inventory.

```sh
npx @@CLI@@ teardown-plan ./plans/terroir
```

This produces a manual removal plan. Pause other writers, verify the resource IDs and confirm that state, audit history, receipts and keys are safely retained before removing anything. Keep Access in place until you disable the installation's `workers.dev` route or detach the custom domain. Preserve the account's shared subdomain and Secrets Store. Revoke temporary credentials after inspection.

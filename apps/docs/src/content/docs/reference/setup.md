---
title: Installation access and recovery keys
description: Prepare a Cloudflare account, choose a vault and understand which credentials the installer uses.
---

## Prepare the account

Choose a Cloudflare account with Workers, Workflows, Containers, D1, R2, Secrets Store and Zero Trust enabled. You need a free hostname in a zone you administer. Avoid overlapping DNS entries, Worker routes and Access applications. Configure an Access identity provider. To enforce MFA, choose [one that reports it](#require-mfa). Confirm the first owner controls the email address and keep independent administrator access to the account.

## Authorize deployment

[Create a temporary API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) with a short expiry and restrict it to the installation account and zone. Use the following permissions. They were enough for a [hosted installation](/reference/compatibility/#what-ran-on-cloudflare). Whether fewer would do was not tested.

| Scope | Read | Edit |
| --- | --- | --- |
| Zone | Zone, DNS, Workers Routes | — |
| Account | Access organizations, identity providers and groups | Access apps and policies, D1, Workers R2 Storage, Workers Scripts, Containers, Secrets Store |

[Binding a secret to a Worker requires Secrets Store Edit](https://developers.cloudflare.com/secrets-store/access-control/). The CLI [attaches the hostname to the Worker](https://developers.cloudflare.com/api/workers/domains/methods/update/). It never needs to administer your account tokens.

Use the hidden prompt or inject `CLOUDFLARE_API_TOKEN` through a trusted environment. Check the selected account and identity provider before confirming. If several match, repeat the command with `--account` and `--idp` set to the intended IDs. Revoke the temporary token at Cloudflare after deployment, including after an interrupted deployment. Closing the shell only ends your local session.

## Require MFA

New projects set `"mfa": "optional"` in `terroir.json`. Access then admits the owner through any identity provider you configured, and it is up to that provider whether it asks for a second factor. **With emailed codes, anyone who can read the owner's email can sign in** and reach your state and secrets. The installer uses emailed codes only if the account has no other provider or you select them with `--idp ID`.

To admit only sign-ins with MFA, choose `required` when you create the project, or change the line before you run `install`.

```sh
npx @terroir-infra/cli@0.0.1 init ./platform --mfa required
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

Access can also [ask for a second factor itself](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/), whichever provider you use. It accepts authenticator apps, security keys and biometrics. Keep `"mfa": "optional"` and turn it on for the account in Zero Trust. We have not tested this with Terroir yet.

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
npx @terroir-infra/cli@0.0.1 init ./platform --recovery file
npx @terroir-infra/cli@0.0.1 install ./platform --recovery-file /protected/acme.key
```

Replace the example path with an unused filename in an existing directory that other users cannot write to. You can also enter the path at the install prompt. The CLI creates a private file (mode `0600`), reads it back and verifies the fingerprint before uploading the runtime key. It never overwrites a file. Only the recovery choice and public fingerprint go into the project. Record the location separately.

Use the same path for preview and deployment. If interrupted, resume with the original file. Normal operation and upgrades do not require the file. For [offline recovery](/operations/backup/#recover-offline-from-r2), pass `--recovery-file PATH` to `pull-state` with the protected copy on the recovery machine.

## What stays on the machine

The generated root contains Terraform configuration, provider and release locks, nonsecret deployment identifiers and vault references. Review it before committing. Keep tokens, secrets, state, backups and plan files out. The CLI uses credentials in memory during setup. Only the explicit `file` option writes the recovery key to disk. Your browser, credential manager and shell have separate session lifetimes. Ordinary `terraform login` in application repositories may still save a local credential.

To inspect the published bytes, see [release checks](/reference/cli/#check-a-download). For access after installation, see [trust boundaries](/reference/trust/).

## Retire an installation

Use the matching release from the parent of the reviewed project. Supply a temporary Cloudflare token to inspect the inventory.

```sh
npx @terroir-infra/cli@0.0.1 teardown-plan ./platform
```

This produces a manual removal plan. Pause other writers, verify the resource IDs and confirm that state, audit history, receipts and keys are safely retained before removing anything. Keep Access in place until the public hostname is detached. Never delete an account's shared store. Revoke temporary credentials after inspection.

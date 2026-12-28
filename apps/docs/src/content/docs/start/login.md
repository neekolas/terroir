---
title: Configuring login
description: Check an existing Zero Trust team, create one with the Cloudflare CLI and connect Google or another login provider.
---

**Cloudflare Zero Trust is required.** Cloudflare Access signs people in before they reach Terroir. You need one Zero Trust team in the deployment account, a working identity provider and an owner who can sign in. The team can serve other applications. The Terroir organization name passed to `--org` is independent of the team name.

## Already using Google or another provider?

Use the **Cloudflare identity provider ID** shown in Zero Trust. A Google OAuth client ID, a client secret or an Access application ID will not work. If you need the ID, [list the providers](#find-your-team-and-provider).

Set the two public IDs below. Run the check with a temporary API token that has **Access: Organizations, Identity Providers, and Groups Read** for that account. Enter it at the hidden prompt or inject `CLOUDFLARE_API_TOKEN` through a trusted host.

```sh
export CLOUDFLARE_ACCOUNT_ID='replace-with-account-id'
export IDP_ID='replace-with-cloudflare-provider-id'
npx @@CLI@@ check-login --account "$CLOUDFLARE_ACCOUNT_ID" --idp "$IDP_ID"
```

Check that the team domain and provider type match your account. If you omit `--idp`, the check selects a single eligible provider or lists the choices. The default prefers other providers over emailed one-time PINs. A PIN can still be used if it is the only choice or you select it explicitly. With a PIN, anyone who can read the owner’s email can sign in.

[Verify the owner](#test-the-owner-and-continue) before running `init`. Pass `--idp "$IDP_ID"` once at initialization. Terroir stores the public ID in `terroir.json` and binds it to the installation lock. During deployment it checks the team again and restricts the browser application to that provider and the owner's email. It leaves your shared login settings and other applications alone.

## Find your team and provider

Use the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) and `jq` in Bash or Zsh. Set `CLOUDFLARE_ACCOUNT_ID` as above and inject the temporary token into the environment. Filter the output to avoid logging provider configuration.

```sh
set -o pipefail
npx cf@1.1.0 zero-trust organization get | jq '{auth_domain}'
```

- If you see your team domain, keep it. List the [identity providers](https://developers.cloudflare.com/api/zero-trust/identity-providers/methods/list/) below.
- If the team is missing, confirm the account and permissions with its administrator before [creating a team](#create-a-zero-trust-team).
- If Cloudflare denies access or the result is unclear, stop. Check the account, token scope and expiry. A failed request does not establish that the team is missing.

```sh
npx cf@1.1.0 zero-trust identity-providers list | jq 'map({id, name, type})'
```

Copy the chosen `id` into `IDP_ID`. Google uses type `google` and Google Workspace uses `google-apps`. If the owner can already sign in through that provider, [test the owner's login](#test-the-owner-and-continue).

## Create a Zero Trust team

Only an account administrator setting up a new team should run this step. Use a temporary token with **Access: Organizations, Identity Providers, and Groups Write**. Choose a unique team name. The domain becomes part of login URLs and OAuth redirects.

```sh
npx cf@1.1.0 zero-trust organization create \
  --name acme-infra --auth-domain acme-infra.cloudflareaccess.com --dry-run
```

Replace both occurrences of `acme-infra`. Review the account and domain in the preview. Remove `--dry-run` to create the team.

If Cloudflare requires a subscription, finish [Zero Trust onboarding](https://developers.cloudflare.com/learning-paths/clientless-access/initial-setup/create-zero-trust-org/) in the dashboard, including plan selection and any required billing details. **Run the team lookup again** before retrying. Onboarding may already have created the team. Check its providers and add one only if needed.

## Connect Google

1. In [Google Auth Platform](https://console.cloud.google.com/auth/overview), choose a project. Configure branding and the audience. If the app is in testing, include the owner as a test user.
2. Create an OAuth client of type **Web application**. Use your actual team domain in both fields. Set the authorized JavaScript origin to `https://acme-infra.cloudflareaccess.com` and the authorized redirect URI to `https://acme-infra.cloudflareaccess.com/cdn-cgi/access/callback`.
3. In Cloudflare Zero Trust, open **Integrations → Identity providers → Add new identity provider → Google**. Enter the client ID and secret directly there and save. Keep the secret out of shell history, agent messages and the project.
4. [List providers](#find-your-team-and-provider) again to obtain the Cloudflare ID.

See Cloudflare's [Google setup](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google/) or use its [Google Workspace integration](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google-workspace/) if you need Workspace groups.

## Test the owner and continue

Under **Integrations → Identity providers**, select **Test** for the chosen provider. Have the owner sign in and confirm the returned email matches `--owner`. Run [the read-only check](#already-using-google-or-another-provider) again if you changed anything. It checks configuration only. The first sign-in to Terroir tests the application policy.

Return to [Install on Cloudflare](/start/install/) with the confirmed IDs. Revoke temporary setup credentials when finished. For automation, follow the [agent handoff](/start/agents/).

## Recommended MFA

We recommend multi-factor authentication (MFA) for everyone who can access Terraform state or approve runs. New installations make MFA optional. To require it, pass `--mfa required` to `init` and select [a provider that reports MFA](/reference/setup/#what-counts-as-mfa). A successful `check-login` confirms the team and provider only.

If your identity provider already enforces MFA, you can keep that setup. To have Cloudflare prompt for a second factor, review [independent MFA](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/) with your administrator. You can apply it to the Terroir browser application without requiring it for every application in your team.

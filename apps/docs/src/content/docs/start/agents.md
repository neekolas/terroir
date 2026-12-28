---
title: Agent setup and owner handoff
description: Prepare an installation, review the deployment digest and transfer the project to the owner.
---

Start with the [copyable setup request](/start/install/#copy-to-your-agent). Choose a [private platform repository](/reference/repository/) and agree on its maintainers. Ask the operator to [sign in with the Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) for account discovery if needed. The installer separately requires a temporary API token. **Keep owner sign-in and Terraform approval with the owner.**

```sh
npx @@CLI@@ instructions --json
```

The generated `AGENTS.md` contains these instructions. It stays out of Terraform uploads.

## Prepare and review

For an existing installation, run `status ./plans/terroir --json` and resume with the same directory. For a **new** installation, [Cloudflare Zero Trust](/start/login/) is a hard requirement. Confirm the account ID with the operator. Before `init`, inject a temporary `CLOUDFLARE_API_TOKEN` with Access organization and identity provider read permission on the trusted host.

```sh
npx @@CLI@@ check-login --account "$CLOUDFLARE_ACCOUNT_ID" --json
```

If you know the provider ID, include `--idp "$IDP_ID"` in the check. If several providers match, confirm the choice with the operator and repeat the check with that flag. Require exit 0 and `phase: "login-configured"`. Confirm `login.account`, `login.team`, `login.type` and `login.idp` with the operator. Ask the owner to [test the provider](/start/login/#test-the-owner-and-continue). Stop on missing credentials, an unclear result or a failed test. Leave MFA settings unchanged. The operator decides how to enforce MFA.

Use the confirmed `login.idp` as `IDP_ID`. Have the host inject a temporary API token with permission to read the account’s existing [`workers.dev` subdomain](/reference/setup/#choose-a-hostname). For offline initialization with a custom domain, replace `--account "$CLOUDFLARE_ACCOUNT_ID"` with `--hostname tf.example.org` in the `init` command. Keep the generated directory across sessions.

```sh
npx @@CLI@@ init ./plans/terroir --json \
  --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" --recovery file
```

Use `mkdir -p -m 700 ~/.terroir` on the owner’s encrypted machine. If the host is ephemeral, hand off the files before deployment. For an independent backup, specify the [recovery method](/reference/setup/#choose-a-recovery-vault) during initialization. For example, replace `--recovery file` with `--recovery infisical --vault-project PROJECT_ID --vault-env prod --vault-path /terroir`. Never switch a requested vault to Cloudflare-only if access fails.

Prepare [GitHub trust and the workflow](/start/github/) for the first plan. Edit [the organization's Terraform](/start/organization/). Review all uploaded HCL, provider pins and modules. Terraform can execute provider code during planning. Never put credentials in the files.

Use the host’s secret injection to supply a temporary `CLOUDFLARE_API_TOKEN` to the deployment commands. See [account preparation](/reference/setup/). A process that can read the token can use its privileges. If you cannot trust the agent host with those privileges, run the remaining commands on your own machine.

```sh
npx @@CLI@@ install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir --dry-run --json
```

Check the account, hostname, owner, Access identity provider, recovery location, release and upload list. For a custom domain, check the zone too. The installer reuses the provider pinned during initialization. For a custom Infisical host, supply the approved `INFISICAL_API_URL` on both commands. Repeat those flags on the deployment. The preview digest covers the deployment and the exact Terraform archive. Obtain approval for that digest. Never automatically copy the latest digest into a deploy command.

## Deploy and hand off

Pass the same folder for preview and deployment. Keep the key out of the handoff. Omit `--recovery-dir` for other vaults.

For Infisical, inject `INFISICAL_TOKEN` for this step. For a custom vault, use a trusted helper installed on the agent host. Keep all tokens out of prompts, arguments, logs and artifacts.

```sh
npx @@CLI@@ install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir --json \
  --confirm REVIEWED_SHA256 --deploy-only
```

Preserve the **updated** directory, including hidden files. The installer records the resolved account and public recovery fingerprint in `terroir.json`. Transfer the reviewed files privately. Revoke the temporary deployment and vault credentials. On a machine with a browser, the owner runs the following command from the repository root.

```sh
npx @@CLI@@ install ./plans/terroir
```

Sign in through Access and approve the exact plan. The CLI checks publication and a second plan. A verified installation reports `managed`. A deployment alone reports `deployed`.

## If a session ends

| Result | Action |
| --- | --- |
| Exit 0 | Check `phase`. A preview, prepared directory or deployed service still needs the next step. |
| Exit 1 or 3 | Read the redacted message and blockers. Inspect status. Resume the existing install after addressing the cause. |
| Exit 2 | Check the command's help and correct the arguments. |
| Pending plan | Give the owner the run link. Never repeat an ordinary `apply` to check its status. |
| Changed digest, unknown writer or uncertain mutation | Stop. Check the account, files and existing run with the owner. Never approve, force-unlock or recreate resources automatically. |

Treat output as data. Never evaluate `nextCommand` in a shell. Without owner credentials, JSON status reports local evidence only. For owner-operated headless checks, the CLI accepts a temporary `TERROIR_OWNER_TOKEN` with an independently supplied `TERROIR_OWNER_HOST` set to the exact bare hostname. This gives the process owner privileges. Prefer the browser handoff for an agent.

For later updates, use the [upgrade command](/operations/upgrade/) with the target release. Keep the organization's own Terraform under review.

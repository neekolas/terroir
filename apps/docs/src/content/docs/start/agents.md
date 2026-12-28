---
title: Install with an agent
description: Give a local or hosted agent a bounded setup task. Review the deployment and finish the first run as the owner.
---

An agent can prepare and deploy Terroir on `workers.dev` when its host can inject a temporary Cloudflare API token. With a custom domain it can prepare the files offline. **Keep owner sign-in and Terraform approval with the owner.** A cloud agent never needs access to your browser or a copy of an owner session.

## Give the agent this task

Replace the example values and select an exact [published release](/reference/cli/). Use a private working directory that you can retrieve after the agent exits.

```text
Prepare Terroir using @terroir-infra/cli@0.0.1 for acme on workers.dev.
The first owner is sam@example.org. Use the workspace starter.
Use the default Cloudflare-only recovery for this trial.
Use only the existing workers.dev subdomain of Cloudflare account ACCOUNT_ID.

Run the pinned CLI's instructions command first. Use --json throughout.
If ./platform already exists, inspect status and resume from that directory.
Otherwise initialize it. Show me the Terraform changes and the install
dry run, including the target account, identity provider and digest.
Wait for my approval of that digest before deploying.

If the host cannot provide credentials privately, stop and tell me
where to resume. Never ask for credentials in chat.
Stop after deployment. Give me the updated directory, the hostname,
the recovery fingerprint and the next owner command.
Do not approve Terraform, change account-wide settings or create CI jobs.
```

## Pick a trusted CLI

Run from a trusted directory outside the customer repository. Use a clean Node.js environment and the intended npm registry. The exact version chooses the publisher's software. The CLI checks the bundled files against its release hashes. If you require a checksum before executing any package code, use the [download instructions](/reference/cli/#check-a-download) first. A modified checkout can also change its own instructions. Compare against the pinned CLI and the operator's task.

```sh
npx @terroir-infra/cli@0.0.1 instructions --json
```

The generated `AGENTS.md` carries the same instructions. It stays out of Terraform uploads.

## Prepare and review

Replace `ACCOUNT_ID` with the approved Cloudflare account ID. Have a trusted host inject a temporary `CLOUDFLARE_API_TOKEN` to read the [account's subdomain](/reference/setup/#choose-a-hostname). Keep the directory across sessions. For an existing installation, run `status ./platform --json` instead of initializing a second root.

```sh
npx @terroir-infra/cli@0.0.1 init ./platform --json \
  --account ACCOUNT_ID --org acme --owner sam@example.org
```

For a custom domain, replace `--account ACCOUNT_ID` with `--hostname tf.example.org` in the `init` command. That option needs no token until `install`.

The default keeps the only key in Cloudflare. Losing it makes state unrecoverable. For an independent backup, specify the [recovery method](/reference/setup/#choose-a-recovery-vault) during initialization. For example, append `--recovery infisical --vault-project PROJECT_ID --vault-env prod --vault-path /terroir`. Never switch a requested vault to Cloudflare-only if access fails.

Edit [the organization's Terraform](/start/organization/). Review all uploaded HCL, provider pins and modules. Terraform can execute provider code during planning. Never put credentials in the files.

Use a trusted host's secret injection to supply a temporary `CLOUDFLARE_API_TOKEN` to the deployment commands. See [account preparation](/reference/setup/). A process that can read the token can use its privileges. If you cannot trust the agent host with those privileges, run the remaining commands on your own machine.

```sh
npx @terroir-infra/cli@0.0.1 install ./platform --account ACCOUNT_ID --dry-run --json
```

Check the account, hostname, owner, Access identity provider, recovery location, release and upload list. For a custom domain, check the zone too. Use `--idp ID` if several identity providers match. For a custom Infisical host, supply the approved `INFISICAL_API_URL` on both commands. Repeat those flags on the deployment. The preview digest covers the deployment and the exact Terraform archive. Obtain approval for that digest. Never automatically copy the latest digest into a deploy command.

## Deploy and hand off

Use file recovery only when the operator explicitly requests it and controls durable private storage on the host. Pass the operator-selected `--recovery-file PATH` to preview and deployment. Never include this file in an agent handoff. On an ephemeral host, stop after initialization and let the operator deploy on a trusted machine.

For Infisical, inject `INFISICAL_TOKEN` for this step. For a custom vault, use a trusted helper installed on the agent host. Keep all tokens out of prompts, arguments, logs and artifacts.

```sh
npx @terroir-infra/cli@0.0.1 install ./platform --account ACCOUNT_ID --json \
  --confirm REVIEWED_SHA256 --deploy-only
```

Preserve the **updated** directory, including hidden files. The installer records the resolved account and public recovery fingerprint in `terroir.json`. Transfer the reviewed files privately. Revoke the temporary deployment and vault credentials. On a machine with a browser, the owner runs the following command from the parent of that directory.

```sh
npx @terroir-infra/cli@0.0.1 install ./platform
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

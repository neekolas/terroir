---
title: Troubleshooting
description: Diagnose Terraform login, workspace access, upload failures, stalled runs and cloud credentials. Know when a retry could repeat a write.
---

:::caution[Did an apply or state upload lose its reply?]
Check **State versions** and any associated run before retrying. A timeout or HTTP 503 can follow a successful write. If you see **Uncertain apply**, stop other writers and [recover the attempt](/operations/recovery/). If Terroir is unreachable, follow [offline recovery](/operations/backup/).
:::

## Installation stopped

| Symptom | Next step |
| --- | --- |
| Zero Trust team missing or access denied | Check the account and temporary token permissions. Ask the administrator to [configure login](/start/login/) and repeat `check-login` before initialization. |
| Several identity providers match | Repeat `check-login --account ID --idp ID` with the Cloudflare provider ID. Pass that ID to `init --idp` or to `install --idp` for an unpinned directory. |
| `init` cannot read the `workers.dev` subdomain | Check the account ID and temporary token. [Configure the subdomain](/reference/setup/#choose-a-hostname) in that account if it has none. |
| The account or subdomain differs from the one used at `init` | Verify the original account and hostname in `terroir.json`. Keep the original project. Do not rename the account subdomain or edit the hostname to get past the check. |
| Access cannot be verified after an interrupted install | Check the control plane in Workers & Pages. Disable its pending `workers.dev` route immediately if enabled. Keep the account subdomain in place. Restore the recorded Access policies and retry from the original directory. |
| No identity provider reports MFA | Choose a [provider that reports MFA](/reference/setup/#what-counts-as-mfa). If you pinned an incompatible provider at init and deployment has never started, prepare a new directory with `--mfa required` and the correct `--idp`. Carry over your reviewed Terraform changes. If deployment has started, keep the original directory and check `status` before taking any action. |
| Access says your account does not have access | Check that you signed in with the owner's email. If the project requires MFA, check that your provider [reports it](/reference/setup/#what-counts-as-mfa). |
| The members policy does not match `mfa` | Compare `mfa` in `terroir.json` with the members policy in Access. [Correct the one that is wrong](/reference/setup/#change-the-setting-later). |
| The deployment preview changed | Recheck the target, files and cloud resources. A new digest needs separate review. |
| Status reports `deployed` | Keep the updated project. Run `install` interactively as owner. This continues setup without repeating a recorded deployment. |
| The owner login cannot return | Use the same computer for browser and CLI, with an available local port from 10000 through 10010. For remote agents, use [owner handoff](/start/agents/). |
| The login reports a different server | Compare `hostname` in `terroir.json` with your installation. The CLI accepts a login only from that server. Don't approve the login again until they match. |
| The login reports that the server did not identify itself | Compare `hostname` in `terroir.json` with the address you normally open. If they differ, stop. If they match, the installation may run a release without this check. Run `terraform login` for the address you normally open, which also works during an upgrade. Supply the new token as `TERROIR_OWNER_TOKEN` and set `TERROIR_OWNER_HOST` to that address without `https://`. Never copy it from the file. Revoke the token afterwards. |
| The CLI stops because other users can write to the temporary and home directories | For a deployment the CLI works in the temporary directory if only you can write there, otherwise in `~/.terroir`. Set `TMPDIR` to a directory that only you can write. Its parent directories must also be closed to other users, so a directory in a shared `/tmp` does not qualify. |
| An unexpected Access application covers the hostname | Look for an Access application with your hostname that you added yourself, and remove it. After an interrupted install or upgrade, it can also be the application that the command was creating. Check the creation time in Cloudflare, delete only that one and repeat the command. If the path is `/mcp` and the message comes from an older release, use the release that you installed last. |
| A first run failed | Inspect that run and reconcile any incomplete write. Only when the service allows a retry, the owner can specify `install ./plans/terroir --retry RUN_ID --reason "why"`. Review the new plan. |
| The verification plan shows changes | Discard it, inspect the cause and compare the committed configuration with the deployment. Never approve changes as a verification shortcut. |

## Terraform cannot discover the service

Use the same hostname in `cloud {}`, `terraform login` and the `tfe` provider. Omit `https://` and any path. For a [local demo](/start/local/), use the current terminal’s port. Each restart creates an empty service.

For a hosted installation, replace the sample hostname and check these routes without credentials or redirects.

```sh
origin=https://tf.example.org
curl -q -sS --max-time 15 -o /dev/null \
  -w 'discovery %{http_code} %{content_type}\n' "$origin/.well-known/terraform.json"
curl -q -sS --max-time 15 -o /dev/null \
  -w 'ping %{http_code}\n' "$origin/api/v2/ping"
```

Expect `discovery 200 application/json` and `ping 204`. A redirect or HTML response on either route points to a routing issue. Check the Access policies on the [installation hostname](/reference/setup/). Keep the browser, `/oauth/authorize` and `/ws/*` behind Access.

## The browser works but the CLI fails

| Symptom | First check |
| --- | --- |
| Cloudflare error 1010 on `workers.dev` | [Browser Integrity Check](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) can block automated requests before Terroir sees them. If you control the client, set a descriptive `User-Agent` header. |
| The consent page names another host | Choose **Cancel**. The page shows the exact `terraform login` command it belongs to. Continue only if you ran that command. |
| Login hangs after consent | Run the CLI and browser on the same computer. The callback uses `localhost` on one port from 10000 through 10010. For **Invalid or expired consent**, start a fresh login. |
| HTTP 401 on the Terraform API | Check the shell’s `HOME`, `TF_CLI_CONFIG_FILE` and host-specific `TF_TOKEN_*` overrides without printing secrets. Run `terraform login` for the correct host. |
| Workspace missing or HTTP 404 | Verify the organization and workspace names. Terroir also hides workspaces without read access. Sign in again in the browser to refresh group membership. |
| HTTP 403 on a specific operation | Check [team grants and project inheritance](/workspaces/access/). A member who can plan may lack permission to queue an apply. |

## State upload fails with HTTP 413

Check which limit the response names. Terroir keeps the existing version current when it rejects an upload. If Terraform changed infrastructure, keep any local recovery file private and [reconcile the interrupted apply](/operations/recovery/) before retrying.

| What failed | What to check |
| --- | --- |
| State request | The default request limit is 95 MiB. An API client sending inline state also has a 12 MiB JSON limit and an 8 MiB limit per decoded file. Use the upload URL for larger snapshots. |
| Output projection | All root outputs together must fit in 2 MiB of compact JSON and 150,000 parser tokens. Marking an output sensitive still counts its value. Export the IDs consumers need instead of entire provider objects. |

To raise the request limit, verify the limit on your hostname and each proxy. In `plans/terroir/terroir.json`, set `verifiedBodyLimitBytes` to the lowest verified limit and `maxBodyBytes` to the upload size you need, up to that limit. Run [`upgrade`](/operations/upgrade/) to deploy the change.

For oversized outputs, reduce them in the source workspace and produce a fresh snapshot. Large values can stay in resource state without being exported. Raising the request limit leaves the output limits unchanged.

## Configuration fails to upload or run

- **HTTP 413 during configuration upload.** The archive limit is 32 MiB compressed and 48 MiB expanded. Exclude unused files with `.terraformignore`. Raising the 95 MiB default state request limit cannot raise these archive limits.
- **No Terraform configuration at the workspace working directory.** The GitHub Action reads committed files at `GITHUB_SHA`. For a workspace rooted at `plans/api-prod`, upload from the repository root and keep `plans/api-prod/*.tf` and its shared modules in the archive.
- **No configuration is available for this workspace.** The browser reuses the configuration from a successful apply. A speculative plan or a no-change plan that skips apply cannot establish it. Start the next reviewed change from Terraform or GitHub.
- **Speculative configuration not permitted.** A plain `terraform plan` requests a speculative run. To check an existing `platform-bootstrap`, [sign in as the owner and run the zero-change check](/operations/recovery/#verify-an-existing-bootstrap-workspace).

## A run appears stuck

Check **Runs** for an earlier plan [awaiting approval](/runs/approvals/). Check the workspace for a lock and **State versions** for **Publication pending**. A normal plan holds its place during review. A saved plan releases it and can become stale. Review a fresh plan if inputs or authorization changed.

A workspace runs up to 25 speculative or saved plans at once, and further plans wait. It refuses new runs with HTTP 429 at 200 unfinished ordinary runs, and new plans at 200 unfinished speculative or saved plans. Cancel runs you no longer need, or wait for some to finish.

If the console says **Disconnected**, choose **Reload log**. For repeated **Reconnecting**, refresh your Access session and check the browser network panel for HTTP 101 on `/ws/org` and the active log’s `/ws/runs/` connection.

During [maintenance](/operations/upgrade/), HTTP 503 with `X-Terroir-Admission: paused` means Terroir declined that request before starting it. Wait for maintenance to end. A 503 without this header leaves the outcome uncertain.

## GitHub or cloud credentials fail

**Terroir token exchange failed.** For 401, compare the audience with the full HTTPS origin. For 403, verify the target workspace and ask the owner to open **GitHub → Test claims**. Use decoded claims only. Include the repository and owner IDs, event, ref, workflow and environment. A [manual apply handoff](/runs/github/) needs `queue` permission. If the job reports `incomplete`, check the run link or workspace history before rerunning.

**AWS or Google Cloud authentication failed.** In **OIDC → Workload identity**, check the workspace, phase and **Deployed digest**. Plan and apply have separate grants. A project move clears activation. For **Revocation required**, have the owner [revoke the stale grant and verify the deployment](/runs/credentials/). Existing sessions can remain valid until expiry.

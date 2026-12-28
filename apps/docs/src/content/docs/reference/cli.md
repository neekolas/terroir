---
title: Terroir CLI
description: Choose a release, inspect setup progress, recover a stalled installation and read machine-readable results.
---

Use `terroir` to operate the installation. Run `terraform` in application repositories as usual. The CLI, bundled modules and service share a version. Choose an exact [published release](https://github.com/neekolas/terroir/releases). You can also [install from source](/start/source/).

```sh
npx @terroir-infra/cli@0.0.1 --version
npx @terroir-infra/cli@0.0.1 --help
npx @terroir-infra/cli@0.0.1 help install
```

## Commands

| Task | Command |
| --- | --- |
| [Prepare an agent](/start/agents/) | `instructions --json` prints setup guidance offline. `init` includes it in the generated `AGENTS.md`. |
| [Generate the organization](/start/install/) | `init ./platform` reads the account's `workers.dev` subdomain with a temporary API token. Supply the account ID at the prompt, with `--account ID` or in `CLOUDFLARE_ACCOUNT_ID`. For offline setup with a custom domain use `--hostname HOST` instead of `--account`. Recovery defaults to `cloudflare-only`. |
| [Preview deployment](/start/agents/) | `install ./platform --dry-run --json` lists proposed changes and the digest for review. |
| [Deploy](/start/install/) | `install ./platform` confirms the account, deploys the service and starts a remote run. Use `--deploy-only` for a handoff before owner sign-in. Repeat `install` with the updated project to resume. |
| [Change your organization](/start/organization/) | `apply ./platform` queues a new plan. The owner approves changes in Terroir. |
| [Change versions or deploy a gateway](/operations/upgrade/) | `upgrade ./platform` uses the target release. Review `--dry-run` before starting maintenance. |
| [Plan retirement](/reference/setup/#retire-an-installation) | `teardown-plan ./platform` lists manual steps. It never deletes resources. |
| [Recover offline](/operations/backup/#recover-offline-from-r2) | `pull-state --installation ./platform` requires an independent key copy and separate bucket credentials. |

Each command accepts `--help`. If the original installer created a `.private` directory, follow the [legacy procedures](/operations/legacy/) for that installation.

## Inspect progress

```sh
npx @terroir-infra/cli@0.0.1 status ./platform --json
```

Without owner authentication this reports local configuration only. For a live check run `status ./platform` interactively as owner, or use [headless authentication](/start/agents/). Read `phase`, `desired` and `running`. A missing running version gives no evidence of deployment. Read `blockers` and check the original run before acting on `nextCommand`. Never pipe suggested commands into a shell. [Agent setup](/start/agents/) covers headless authentication and owner handoff.

| Exit | Meaning | Next step |
| --- | --- | --- |
| `0` | Command completed | Check the returned phase. |
| `1` | Operation failed | Inspect the last operation before retrying. |
| `2` | Invalid usage | Run the command with `--help`. |
| `3` | Blocked or awaiting approval | Review the reason. A pending upgrade can leave the service in maintenance. |

## Check a download

`npx` runs the selected npm package. You trust its publisher. The CLI checks the deployment bundle and records the release identity in `terroir.lock.json`. A checksum can detect a changed file. A publisher who can replace both the code and checksum can change both together.

To check the CLI before running it, download `terroir.json` and the CLI archive from the same release. Run this in the download directory with Node.js. Use the exact package version you chose, including any prerelease suffix.

```sh
node --input-type=module - @terroir-infra/cli@0.0.1 <<'JS'
import assert from "node:assert/strict";
import { readFileSync as read } from "node:fs";
import { createHash } from "node:crypto";
const version = process.argv[2].split("@").at(-1);
const manifest = JSON.parse(read("terroir.json", "utf8"));
assert.equal(manifest.version, version);
const cli = manifest.packages.find(p => p.name === "@terroir-infra/cli");
assert.equal(cli.file, "terroir-infra-cli-" + version + ".tgz");
assert.equal(cli.sha256, createHash("sha256").update(read(cli.file)).digest("hex"));
console.log("CLI archive matches release", version);
JS
```

Use the checked archive to run the CLI if you need those exact bytes. Keep [GitHub Actions](/runs/github/) pinned separately by commit.

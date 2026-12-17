---
title: Terroir CLI
description: Choose a release, inspect setup progress, recover a stalled installation and read machine-readable results.
---

Use `terroir` to operate the installation. Run `terraform` in application repositories as usual.

The CLI, Terraform modules and service share a release number. Use the exact version from the reviewed release. The examples assume the maintainer has [published that version](https://github.com/neekolas/terroir/blob/main/docs/release.md) to npm and the corresponding signed GitHub release is complete. Until publication, use the [local walkthrough](/start/local/) to try the service.

```sh
npx @terroir-infra/cli@0.0.1 --version
npx @terroir-infra/cli@0.0.1 --help
pnpm dlx @terroir-infra/cli@0.0.1 help upgrade
```

Every command accepts `--help`. Leave GitHub Actions pinned to their reviewed commit until you are ready to [update the workflow](/runs/github/) separately.

## Commands

Most commands take the path to the platform Terraform root. Use the same path throughout setup. Its private sibling stores the operator login and receipts.

| Task | Commands |
| --- | --- |
| [Create the installation](/start/install/) | `init` prepares local files. `infra` applies infrastructure. `seed` takes the public key fingerprint after the directory. |
| [Deploy and check Access](/start/install/#4-seed-deploy-and-test-access) | `deploy` installs the service. `domain` attaches the hostname. `probe` checks public routes. |
| [Configure the organization](/start/install/#5-configure-the-organization-and-revoke-setup-access) | `org` imports the organization and revokes the setup credential. `org-owner` and `revoke` help recover an interrupted setup. |
| [Transfer state](/start/migrate/) | `cutover` migrates the initial state. `verify` checks that first copy before further writes. |
| [Change versions](/operations/upgrade/) | `upgrade` uses the **target** CLI version. Use `--dry-run` to check prerequisites or `--resume` to continue an upgrade. |
| [Deploy settings](/operations/upgrade/#manual-maintenance) | Use `gateway` for cloud grants or `release` for core settings under manual maintenance. `gateway-digest` takes a manifest file and prints the digest. |
| [Recover offline](/operations/backup/#recover-offline-from-r2) | `fingerprint` checks the escrow key. `pull-state` reads a verified state into a new private file. These commands take flags instead of a platform directory. |

## Inspect progress

```sh
npx @terroir-infra/cli@0.0.1 status "$HOME/platform-infra" --json
```

Use `status` to inspect local installation evidence. On a managed installation with owner credentials it also checks the running service. Verify state through the [owner checks](/operations/recovery/#verify-an-existing-bootstrap-workspace). A local receipt alone cannot establish that a deployment succeeded.

With `--json`, read the result from stdout. `phase` identifies the current step. `desired` and `running` identify versions when known. Read `blockers` before acting on `nextCommand`. An upgrade can also report `upgradeId`, `runId` and `changes`. When approval is pending, `reviewedPlan` includes the saved plan SHA-256 and operations with values redacted. Never pipe a suggested command directly into a shell. A person must review changes before approving them.

| Exit code | Meaning | Next step |
| --- | --- | --- |
| `0` | Command completed | Check the returned phase. |
| `1` | Operation failed | Inspect the last operation before retrying. |
| `2` | Invalid usage | Run the command with `--help`. |
| `3` | Blocked or awaiting approval | Review the reason. During an upgrade, a pending decision can leave the service in maintenance. |

Keep credentials in the approved environment or private files. Never put token values or seed bytes on the command line. Keep operator output private, including Terraform prompts and deployment logs.

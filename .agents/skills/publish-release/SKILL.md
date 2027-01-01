---
name: publish-release
description: Publishes the Terroir version on main to npm, GHCR and GitHub releases. Use only when a person asks to publish a release.
disable-model-invocation: true
---

# Publish Terroir

The [manual workflow](../../../.github/workflows/release.yml) publishes the commit at the tip of `main`. It never deploys a Terroir installation or runs on push. Operators choose when to [upgrade](../../../apps/docs/src/content/docs/operations/upgrade.md).

Publishing is public and can't be undone. For the first release, complete the [one-time setup](references/first-time-setup.md). If a run stops partway, follow [recovery](references/recovery.md) before doing anything else.

Choose the kind of release when you start the workflow. No pull request or local step sets the version. The workflow counts from the last stable version on npm. If a specific stable version was requested, choose `exact` and enter a version newer than the last stable release. Leave the version field empty for all other choices.

| `release` | After `0.1.2` it publishes | npm tag |
| --- | --- | --- |
| `prerelease`, the default | `0.1.3-prerelease-2679081`, with the short commit | `next` |
| `patch` | `0.1.3` | `latest` |
| `minor` | `0.2.0` | `latest` |
| `major` | `1.0.0` | `latest` |
| `exact` | The requested stable version | `latest` |

Choose **Actions → Publish Terroir → Run workflow → main** or run one of these commands.

```sh
gh workflow run release.yml --ref main                    # prerelease
gh workflow run release.yml --ref main -f release=patch   # stable
gh workflow run release.yml --ref main -f release=exact -f version=0.1.4
```

A prerelease commits nothing. Its installation can upgrade to the stable release of the same version, but not to another prerelease of it.

## What the workflow does

1. **Build.** It points the branch `release-candidate` at the commit. GitHub only lets the workflow tag a commit whose workflow files are on some branch, and `main` can change before the approval. The branch needs no cleanup. Then the workflow sets the version in [VERSION](../../../VERSION), all workspace package manifests, the Terraform release pin and the operator examples. It checks the bootstrap code and both Action bundles, builds the UI, Workers and Linux runner, and pins the runner image by digest. The CLI embeds a schema 2 manifest with the version, commit, runner reference and SHA-256 hashes of the executable, runtime bundle and modules. The release manifest adds the SHA-256 of each package archive and the manual ZIP. The build checks the version pins, guide index and legacy redirect in the generated site.
2. **Verify.** A separate job with read-only access tests a copy of these files, because it runs code from earlier releases. It initializes an installation with synthetic values, rejects a modified bundle and previews template changes from the first and previous stable releases. The previous Actions run against the current HTTP fixtures. No job uses a Cloudflare installation, so qualify live installations, upgrades and Actions separately before claiming support.
3. **Publish.** This job waits for one approval on the GitHub environment `release`. The run summary shows the version, npm tag, commit and changes to the approver. The job creates the version tag, publishes each archive to npm in dependency order with the CLI last, and publishes the GitHub release with `terroir.json`.
4. **Set the version on `main`.** For a stable release, the last step commits the version to `main`.

5. **Publish the manual.** When `TERROIR_DOCS_SITE` is set, the Pages job deploys the same static files as the documentation package and release ZIP. Check the live installation guide and `llms.txt` for the CLI version.

**Treat the GitHub release as the completion record.** The tag and some packages can exist briefly before it.

Commits merged to `main` after the run started don't stop the release and are not part of it. Approve within 24 hours of starting the run, or start a new one. The job also stops if another stable version reached npm since the run started, or if `next` is a prerelease from a later commit.

A stable tag names a commit that only sets the version, on top of the `main` commit that was built. npm provenance and `terroir.json` name that `main` commit. If `main` has not moved, it receives the tagged commit. Otherwise it receives its own version commit on top of the newer commits. If `main` already has the version, no version commit is made and the tag names the `main` commit.

Action users can keep their existing commit SHA. Operators can [check a download](../../../apps/docs/src/content/docs/reference/cli.md) before running it.

---
name: publish-release
description: Publishes the Terroir version on main to npm, GHCR and GitHub releases. Use only when a person asks to publish a release.
disable-model-invocation: true
---

# Publish Terroir

The [manual workflow](../../../.github/workflows/release.yml) publishes the version already on `main`. It never deploys a Terroir installation or runs on push. Operators choose when to [upgrade](../../../apps/docs/src/content/docs/operations/upgrade.md).

Publishing is public and can't be undone. For the first release, complete the [one-time setup](references/first-time-setup.md). If a run stops partway, follow [recovery](references/recovery.md) before doing anything else.

Choose a prerelease or a stable release when you start the workflow. A prerelease, the default, publishes the version in `VERSION` with the commit added, such as `0.0.1-prerelease-2679081`. npm gets it under the tag `next`, GitHub marks it as a prerelease and nothing is committed. A prerelease installation can upgrade to the stable release of the same version, but not to another prerelease of it.

The first stable release publishes the version already in [VERSION](../../../VERSION). For each later stable release, run `pnpm release:bump` on a clean branch. It increments the patch in that file, all workspace package manifests, the Terraform release pin and operator examples. Both Workers use the root version. Review the diff, run `pnpm release:check` and commit. The script leaves tags and publication to the workflow.

After integrating on `main`, choose **Actions → Publish Terroir → Run workflow → main** or run the following command from the repository.

```sh
gh workflow run release.yml --ref main                      # prerelease
gh workflow run release.yml --ref main -f prerelease=false  # stable
```

The workflow checks release pins, the main commit, bootstrap code and both Action bundles. It builds the UI and Workers before assembling the CLI. It builds the Linux runner and pins the image by digest. The CLI embeds a schema 2 manifest containing the version, commit, runner reference and SHA-256 hashes of the executable, runtime bundle and modules. The workflow packs every workspace, checks exact internal dependency pins and adds the SHA-256 of each archive to the release manifest. A separate job with read-only access then tests a copy of these files, because it runs code from earlier releases. Its smoke tests exercise initialization with synthetic values, reject a modified bundle and preview template changes from the first and previous compatible releases. The previous Actions run against the current HTTP fixtures. Qualify live installations, upgrades and Actions separately before claiming support. The release jobs use no Cloudflare installation.

After checks pass, the publishing job waits for one approval on the GitHub environment `release`. If `main` moves before the approval, the job stops and you start the workflow again. The job creates the version tag, runs `pnpm publish` for each exact archive in dependency order and publishes the GitHub release with `terroir.json` last. It checks the tag again directly before and after it creates that release. **Treat the GitHub release as the completion record.** The tag and some packages can exist briefly before it. Action users can keep their existing commit SHA.

Operators can [check a download](../../../apps/docs/src/content/docs/reference/cli.md) before running it.

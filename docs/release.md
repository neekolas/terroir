# Publish Terroir

The [manual workflow](../.github/workflows/release.yml) publishes the version already on `main`. It never deploys a Terroir installation or runs on push. Operators choose when to [upgrade](../apps/docs/src/content/docs/operations/upgrade.md).

## Set up once

1. Review what becomes public. All workspace packages under `@terroir-infra` become public, including the CLI, deployment sources, UI, docs, libraries, Terraform modules, migrations and dependency lock. The private root package stays unpublished. The GHCR image includes the runner. Even with a private Git repository, these artifacts expose the repository name and the manifest exposes the commit. GitHub release assets and Actions access follow repository permissions. npm [does not generate provenance for private source repositories](https://docs.npmjs.com/trusted-publishers/).
2. Protect the GitHub environment `release`. Allow only `main`, require a maintainer review and enable [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases). The workflow needs GitHub-hosted Linux runners, permission to create tags and releases, and write access to `ghcr.io/neekolas/terroir-runner`. Make the [GHCR package public](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). If GitHub creates it as private on first push, the anonymous pull check will stop the run before tagging. Review the image, set its visibility and dispatch again.
3. Sign in to npm with a **personal account** that can create public packages under `@terroir-infra` and manage their publishing settings. Enable two-factor authentication. Use [npm 11.15 or later](https://docs.npmjs.com/cli/v11/commands/npm-trust/) and run these commands from the repository root.

   ```sh
   npm login --auth-type=web --registry=https://registry.npmjs.org/
   npm whoami --registry=https://registry.npmjs.org/
   npm org ls terroir-infra "$(npm whoami --registry=https://registry.npmjs.org/)" --json --registry=https://registry.npmjs.org/
   pnpm release:setup
   ```

4. Check the printed username, membership and package names. If membership is empty, switch accounts or join the npm organization. Use the personal username printed by `npm whoami`. Check it before continuing. The commands without `--dry-run` **make public changes**. npm requires the package to exist before it can trust a workflow. The reserve step publishes only a package manifest at `0.0.0-bootstrap` under the `bootstrap` tag for each missing name. It skips existing names and never publishes the version in [VERSION](../VERSION).

   ```sh
   user="$(npm whoami --registry=https://registry.npmjs.org/)"
   pnpm release:setup reserve "$user" --dry-run
   pnpm release:setup reserve "$user"
   pnpm release:setup trust "$user" --dry-run
   pnpm release:setup trust "$user"
   ```

   If the organization already owns the names, skip reservation. Check `npm access list packages terroir-infra` for the authenticated inventory. Newly reserved packages can return 404 on public metadata requests. The setup script recognizes the bootstrap tag and [npm’s staging placeholder](https://docs.npmjs.com/staged-publishing/). It skips packages with existing publishers. Review those settings separately.

   Check each [trusted publisher](https://docs.npmjs.com/trusted-publishers/) prompt for `neekolas/terroir`, workflow `release.yml`, environment `release` and direct publish permission. To finish an interrupted setup, append one package name to either command, for example `pnpm release:setup trust "$user" @terroir-infra/cli`. Inspect existing settings with `npm trust list @terroir-infra/cli`. Keep npm tokens and customer cloud credentials out of GitHub.

## Publish a version

The first release publishes the version already in [VERSION](../VERSION). For each later release, run `pnpm release:bump` on a clean branch. It increments the patch in that file, all workspace package manifests, the Terraform release pin and operator examples. Both Workers use the root version. Review the diff, run `pnpm release:check` and commit. The script leaves tags and publication to the workflow.

After integrating on `main`, choose **Actions → Publish Terroir → Run workflow → main** or run the following command from the repository.

```sh
gh workflow run release.yml --ref main
```

The workflow checks release pins, the main commit, bootstrap code and both Action bundles. It builds the UI and Workers before assembling the CLI. It builds the Linux runner and pins the image by digest. The CLI embeds a schema 2 manifest containing the version, commit, runner reference and SHA-256 hashes of the executable, runtime bundle and modules. The workflow packs every workspace, checks exact internal dependency pins and adds the SHA-256 of each archive to the release manifest. Smoke tests exercise initialization with synthetic values, reject a modified bundle and preview template changes from the first and previous compatible releases. The previous Actions run against the current HTTP fixtures. Qualify live installations, upgrades and Actions separately before claiming support. The release jobs use no Cloudflare installation.

After checks pass, the publishing job creates `v<VERSION>`, runs `pnpm publish` for each exact archive in dependency order and publishes the GitHub release with `terroir.json` last. **Treat the GitHub release as the completion record.** The tag and some packages can exist briefly before it. Action users can keep their existing commit SHA.

## Verify and recover

Operators trust the publisher and choose an exact version. Checksums catch corrupted or mismatched bytes. They cannot identify a publisher if the package and expected digest are both replaced. To check a download before running any package code, download the release’s `terroir.json` and `terroir-infra-cli-<version>.tgz`. Set `version` to the chosen version, then run the following command.

```sh
node --input-type=module - "$version" <<'JS'
import assert from "node:assert/strict";
import { readFileSync as read } from "node:fs";
import { createHash } from "node:crypto";
const version = process.argv[2];
const manifest = JSON.parse(read("terroir.json"));
assert.equal(manifest.schema, 2);
assert.equal(manifest.version, version);
const cli = manifest.packages.find(pkg => pkg.name === "@terroir-infra/cli");
assert.equal(cli.sha256, createHash("sha256").update(read(`terroir-infra-cli-${version}.tgz`)).digest("hex"));
JS
```

Retain the original CLI and receipt for legacy installations that pin a signing key. The new release format cannot replace that pin. Migrating an existing installation requires a separate ownership transfer.

If publishing stops after tagging, keep `main` at the verified commit and **rerun only the failed jobs** within seven days. This reuses the original artifact. An existing tag must point to that commit. A published npm version must have exactly the same integrity. Inspect any GitHub draft and its assets before completing publication. Never move a release tag, replace an archive or substitute a rebuilt package for published bytes. Retain every runner image referenced by a release.

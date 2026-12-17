# Publish Terroir

The [manual workflow](../.github/workflows/release.yml) publishes the version already on `main`. It never deploys a Terroir installation or runs on push. Operators choose when to [upgrade](../apps/docs/src/content/docs/operations/upgrade.md).

## Set up once

1. Review what becomes public. All workspace packages under `@terroir-infra` become public, including the CLI, deployment sources, UI, docs, libraries, Terraform modules, migrations and dependency lock. The private root package stays unpublished. The GHCR image includes the runner. Even with a private Git repository, these artifacts expose the repository name and the signed manifest exposes the commit. GitHub release assets and Actions access follow repository permissions. npm [does not generate provenance for private source repositories](https://docs.npmjs.com/trusted-publishers/).
2. Protect the GitHub environment `release`. Allow only `main`, require a maintainer review and enable [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases). The workflow needs GitHub-hosted Linux runners, permission to create tags and releases, and write access to `ghcr.io/neekolas/terroir-runner`. Make the [GHCR package public](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). If GitHub creates it as private on first push, the anonymous pull check will stop the run before tagging. Review the image, set its visibility and dispatch again.
3. Generate a dedicated Ed25519 key offline in a new directory outside the repository. Save the PKCS#8 private PEM as the environment secret `TERROIR_SIGNING_KEY` and the SPKI public PEM as the environment variable `TERROIR_RELEASE_PUBLIC_KEY`. Keep an offline backup. Changing the key breaks upgrades from existing installations.

   ```sh
   umask 077
   openssl genpkey -algorithm ED25519 -out signing.pem
   openssl pkey -in signing.pem -pubout -out terroir.pem
   ```

4. Sign in to npm with a **personal account** that can create public packages under `@terroir-infra` and manage their publishing settings. Enable two-factor authentication. Use [npm 11.15 or later](https://docs.npmjs.com/cli/v11/commands/npm-trust/) and run these commands from the repository root.

   ```sh
   npm login --auth-type=web --registry=https://registry.npmjs.org/
   npm whoami --registry=https://registry.npmjs.org/
   npm org ls terroir-infra "$(npm whoami --registry=https://registry.npmjs.org/)" --json --registry=https://registry.npmjs.org/
   pnpm release:setup
   ```

5. Check the printed username, membership and package names. If membership is empty, switch accounts or join the npm organization. Use the personal username printed by `npm whoami`. Check it before continuing. The commands without `--dry-run` **make public changes**. npm requires the package to exist before it can trust a workflow. The reserve step publishes only a package manifest at `0.0.0-bootstrap` under the `bootstrap` tag for each missing name. It skips existing names and leaves `0.0.1` for the first release.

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

Start with `0.0.1`. For subsequent releases, run `pnpm release:bump` on a clean branch. It increments the patch in [VERSION](../VERSION), all workspace package manifests, the Terraform release pin and operator examples. Both Workers use the root version. Review the diff, run `pnpm release:check` and commit. The script leaves tags and publication to the workflow.

After integrating on `main`, choose **Actions → Publish Terroir → Run workflow → main** or run the following command from the repository.

```sh
gh workflow run release.yml --ref main
```

The workflow checks release pins, the main commit, bootstrap code and both Action bundles. It runs each package’s `build:release` script when present. It builds the Linux runner and pins the digest. It signs the CLI and runtime archive, packs every workspace with pnpm, checks exact internal version pins and signs the hash of each archive in dependency order. A disposable installation exercises CLI initialization and template refresh from the current, previous and first releases. The previous Actions run against the current HTTP fixtures. Qualify live installations, upgrades and Actions separately before claiming support. The release jobs use no Cloudflare installation.

After checks pass, the publishing job creates `v<VERSION>`, runs `pnpm publish` for each exact archive in dependency order and publishes the GitHub release with `terroir.json` last. **Treat the signed GitHub release as the completion record.** The tag and some packages can exist briefly before it. Action users can keep their existing commit SHA.

## Verify and recover

Distribute the public key through a trusted channel independent of the package. Operators can set `TERROIR_RELEASE_KEY_FILE` to that PEM before installation. The CLI records the first signing key in the private installation receipt. For a separate check before executing any npm code, download the release’s `terroir.json` and `terroir-infra-cli-<version>.tgz`. Use the independent public key and the expected version.

```sh
node --input-type=module - "$TERROIR_RELEASE_KEY_FILE" "$version" <<'JS'
import assert from "node:assert/strict";
import { readFileSync as read } from "node:fs";
import { createHash, verify } from "node:crypto";
const [, , key, version] = process.argv;
const { manifest, signature } = JSON.parse(read("terroir.json"));
assert(verify(null, Buffer.from(JSON.stringify(manifest)), read(key), Buffer.from(signature, "base64")));
assert.equal(manifest.version, version);
const cli = manifest.packages.find(pkg => pkg.name === "@terroir-infra/cli");
assert.equal(cli.sha256, createHash("sha256").update(read(`terroir-infra-cli-${version}.tgz`)).digest("hex"));
JS
```

If publishing stops after tagging, keep `main` at the verified commit and **rerun only the failed jobs** within seven days. This reuses the signed artifact. An existing tag must point to that commit. A published npm version must have exactly the same integrity. Inspect any GitHub draft and its assets before completing publication. Never move a release tag, replace an archive or substitute a rebuilt package for signed bytes. Retain every runner image referenced by a release.

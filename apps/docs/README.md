# Terroir manual

The [guides](src/content/docs) cover the first local apply, installation on Cloudflare, workspaces, runs, the [Terroir CLI](src/content/docs/reference/cli.md), [upgrades](src/content/docs/operations/upgrade.md), recovery and current release limits. Astro and Starlight build them as a static site. Fonts and search run locally. Neither interactive example contacts a Terroir service.

## Read locally

Use Node 24.22.1 and pnpm 10.33.4 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run docs
```

Open the loopback URL Astro prints. Search is available in the built site. Use Ctrl+C to stop it. The preview and development commands reserve ports through the [worktree launcher](../../tools/lane.ts). The Astro process stays in the foreground so the lease lasts until the server exits.

## Edit a guide

1. Run `pnpm run docs:dev` for live edits. Use `pnpm run docs` to test search after editing.
2. Edit Markdown or MDX in [the collection](src/content/docs). Register new pages in [navigation.ts](src/navigation.ts). The sidebar and page order share that index.
3. Keep examples aligned with the source. The local walkthrough and the organization guides embed excerpts from the [project README](../../README.md), [installer templates](../../tools/bootstrap/scaffold-template.ts) and [working examples](../../infra/examples). The [run explorer](src/interactive/run.ts) and [GitHub example](src/components/RuleTester.astro) call the same decision functions as the service.
4. Run `pnpm --filter @terroir-infra/docs check` and `pnpm run docs:build`. Check links, copied examples, keyboard access and the narrow layout in both themes. Use `pnpm run docs:preview` to serve the latest build.

## Publish the website

The [release workflow](../../.github/workflows/release.yml) publishes the [homepage](src/pages/index.astro) and [manual](src/content/docs/start/install.md) as an npm package and a versioned GitHub release ZIP. When `TERROIR_DOCS_SITE` is set, the Pages job deploys the checked build after release publication.

For a separate update, run [Publish website](../../.github/workflows/pages.yml) from GitHub Actions or use `gh workflow run pages.yml --ref main`. It builds from `main` and pins the CLI examples to the newest published GitHub release, including prereleases. Only `apps/docs/dist/` goes to [GitHub Pages](https://neekolas.github.io/terroir/). This manual workflow ships no packages.

Set the Pages source to GitHub Actions and the repository variable `TERROIR_DOCS_SITE` to `https://neekolas.github.io/terroir`. To preview the project path locally, run `TERROIR_DOCS_SITE=https://neekolas.github.io/terroir pnpm run docs` and open `/terroir/` on the preview server.

## Publish a static build

Use `@@CLI@@` for the versioned npm command, `@@RELEASE@@` for the CLI and module release number, and `@@ACTION@@` for the release commit. [versions.mjs](versions.mjs) reads the root VERSION and resolves external tool pins from their own sources. The [agent index](src/pages/llms.txt.ts) includes every guide.

Set `TERROIR_DOCS_SITE` to the final HTTPS URL when running `pnpm run docs:build` to include canonical URLs, absolute social preview URLs and a sitemap. Without it Astro skips the sitemap and emits a warning. Serve the contents of `apps/docs/dist/` at the configured base path. Use `404.html` for missing pages and preserve the 404 status. Serve WebAssembly as `application/wasm` for Pagefind search.

The build is independent of the Terroir application. Publishing a manual requires no Terraform state, account credentials or deployment of the service.

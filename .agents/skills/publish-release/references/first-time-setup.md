# Set up publishing once

1. Review what becomes public. All workspace packages under `@terroir-infra` become public, including the CLI, deployment sources, UI, docs, libraries, Terraform modules, migrations and dependency lock. The private root package stays unpublished. The GHCR image includes the runner. Even with a private Git repository, these artifacts expose the repository name and the manifest exposes the commit. GitHub release assets and Actions access follow repository permissions. npm [does not generate provenance for private source repositories](https://docs.npmjs.com/trusted-publishers/).
2. Protect the GitHub environment `release`. Allow only `main` and require a maintainer review. Only the publishing job uses it, so a release needs one approval. Before the first release, enable [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) and add a [tag ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) for `v*` that restricts updates and deletions with an empty bypass list. Leave creation unrestricted, because the workflow creates the tags. A repository administrator can run these commands.

   ```sh
   gh api -X PUT repos/neekolas/terroir/immutable-releases
   gh api -X POST repos/neekolas/terroir/rulesets --input - <<'E'
   {"name":"Version tags","target":"tag","enforcement":"active","bypass_actors":[],
    "conditions":{"ref_name":{"include":["refs/tags/v*"],"exclude":[]}},
    "rules":[{"type":"update"},{"type":"deletion"}]}
   E
   ```

   The workflow needs GitHub-hosted Linux runners, permission to create tags and releases, and write access to `ghcr.io/neekolas/terroir-runner`. Make the [GHCR package public](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). If GitHub creates it as private on first push, the anonymous pull check will stop the run before tagging. Review the image, set its visibility and dispatch again.
3. Create a [GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) that sets the version on `main` after a stable release. Make it private, turn its webhook off and give it one repository permission, **Contents: Read and write**. Install it on this repository only. Generate a private key and store it with the client ID in the environment `release`. Then delete the downloaded file. A stable release stops before tagging if either value is missing.

   ```sh
   gh variable set RELEASE_APP_CLIENT_ID --repo neekolas/terroir --env release --body CLIENT_ID
   gh secret set RELEASE_APP_PRIVATE_KEY --repo neekolas/terroir --env release < app.private-key.pem
   ```

   Protect `main` with two rulesets. The ruleset `main` requires a pull request and the check `test`, and the App can bypass it. The ruleset `main history` blocks deletion and force pushes for everyone. These commands add the second ruleset, then move its rules out of the first one and add the App. Replace `APP_ID` with the numeric App ID.

   ```sh
   gh api -X POST repos/neekolas/terroir/rulesets --input - <<'E'
   {"name":"main history","target":"branch","enforcement":"active","bypass_actors":[],
    "conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},
    "rules":[{"type":"deletion"},{"type":"non_fast_forward"}]}
   E
   id="$(gh api repos/neekolas/terroir/rulesets --jq '.[] | select(.name == "main") | .id')"
   gh api "repos/neekolas/terroir/rulesets/$id" | jq --argjson app APP_ID '
     .rules |= map(select(.type != "deletion" and .type != "non_fast_forward"))
     | .bypass_actors += [{actor_id: $app, actor_type: "Integration", bypass_mode: "always"}]
     | {name, target, enforcement, conditions, rules, bypass_actors}' |
     gh api -X PUT "repos/neekolas/terroir/rulesets/$id" --input -
   ```
4. Sign in to npm with a **personal account** that can create public packages under `@terroir-infra` and manage their publishing settings. Enable two-factor authentication. Use [npm 11.15 or later](https://docs.npmjs.com/cli/v11/commands/npm-trust/) and run these commands from the repository root.

   ```sh
   npm login --auth-type=web --registry=https://registry.npmjs.org/
   npm whoami --registry=https://registry.npmjs.org/
   npm org ls terroir-infra "$(npm whoami --registry=https://registry.npmjs.org/)" --json --registry=https://registry.npmjs.org/
   pnpm release:setup
   ```

5. Check the printed username, membership and package names. If membership is empty, switch accounts or join the npm organization. Use the personal username printed by `npm whoami`. Check it before continuing. The commands without `--dry-run` **make public changes**. npm requires the package to exist before it can trust a workflow. The reserve step publishes only a package manifest at `0.0.0-bootstrap` under the `bootstrap` tag for each missing name. It skips existing names and never publishes the version in [VERSION](../../../../VERSION).

   ```sh
   user="$(npm whoami --registry=https://registry.npmjs.org/)"
   pnpm release:setup reserve "$user" --dry-run
   pnpm release:setup reserve "$user"
   pnpm release:setup trust "$user" --dry-run
   pnpm release:setup trust "$user"
   ```

   If the organization already owns the names, skip reservation. Check `npm access list packages terroir-infra` for the authenticated inventory. Newly reserved packages can return 404 on public metadata requests. The setup script recognizes the bootstrap tag and [npm’s staging placeholder](https://docs.npmjs.com/staged-publishing/). It skips packages with existing publishers. Review those settings separately.

   Check each [trusted publisher](https://docs.npmjs.com/trusted-publishers/) prompt for `neekolas/terroir`, workflow `release.yml`, environment `release` and direct publish permission. To finish an interrupted setup, append one package name to either command, for example `pnpm release:setup trust "$user" @terroir-infra/cli`. Inspect existing settings with `npm trust list @terroir-infra/cli`. A new publisher [expires after 2 days](https://docs.npmjs.com/trusted-publishers/) unless a release publishes through it, so run this step shortly before the first release. If it expires, delete the entry in the package settings and run `pnpm release:setup trust` again.

   Keep npm tokens and customer cloud credentials out of GitHub.

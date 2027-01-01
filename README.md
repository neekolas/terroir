# Terroir

A free, self-hosted [MIT-licensed](LICENSE) Terraform service for your Cloudflare account. Use a stock Terraform `cloud {}` block to store state, queue remote plans and review changes in the browser. Manage projects, workspaces and access with the Terraform Enterprise provider.

**Release candidate.** The starting client is Terraform 1.17.3 with `hashicorp/tfe` 0.84.0. Compatibility is scoped to [the supported workflows](docs/architecture/09-implementation-contracts.md). Check the [compatibility and release status](apps/docs/src/content/docs/reference/compatibility.md) before trusting the service with live state.

Run `pnpm run docs` after installing dependencies to open the [Astro manual](apps/docs/README.md) locally. It includes a small organization, a GitHub Actions trust simulator and a run you can step through from approval to recovery.

## Install on Cloudflare

Use an exact [published CLI release](apps/docs/src/content/docs/reference/cli.md) or [install from source](apps/docs/src/content/docs/start/source.md). Terroir uses your account’s [`workers.dev` subdomain](apps/docs/src/content/docs/reference/setup.md#choose-a-hostname) by default. To use your own domain, replace `--account "$CLOUDFLARE_ACCOUNT_ID"` with `--hostname tf.example.org` in the `init` command.

**Cloudflare Zero Trust is required.** [Configure login](apps/docs/src/content/docs/start/login.md), set the account and provider IDs, and test the owner's login before initialization. Have a temporary Cloudflare API token ready.

Set your organization and owner below. The example saves a plaintext recovery key on encrypted storage outside Git. Without a [recovery option](apps/docs/src/content/docs/reference/setup.md#choose-a-recovery-vault), Cloudflare holds the only key. Review `plans/terroir/workspaces.tf` before deployment.

```sh
npx @terroir-infra/cli@0.0.2 check-login --account "$CLOUDFLARE_ACCOUNT_ID" --idp "$IDP_ID"
mkdir -p -m 700 ~/.terroir
npx @terroir-infra/cli@0.0.2 init ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" --recovery file
npx @terroir-infra/cli@0.0.2 install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir
```

The installer manages the Cloudflare deployment. The first Terraform run happens remotely in `platform-bootstrap`. Approve the plan as the owner and keep the generated directory in a protected repository.

- [Install on Cloudflare](apps/docs/src/content/docs/start/install.md) or [give the task to an agent](apps/docs/src/content/docs/start/agents.md). See [account access and vault options](apps/docs/src/content/docs/reference/setup.md) for credentials and recovery.
- [Continue a legacy installation](apps/docs/src/content/docs/operations/legacy.md) if the original CLI created a private sibling directory.
- [Model an organization in Terraform](infra/examples/README.md). Link projects, teams and workspaces by reference. Put GitHub trust on the workspace it governs.
- [Configure GitHub Actions](actions/README.md). Set separate rules for plan and apply per workspace. A plan can read state and execute provider code. Restrict the workflow and source code that may request a proof.
- [Let AI agents work in Terroir](apps/docs/src/content/docs/workspaces/agents.md). They connect over MCP to find out why a run failed, and start or approve runs if you allow it.
- [Upgrade the service](apps/docs/src/content/docs/operations/upgrade.md). Plan for downtime while the CLI drains work, deploys the core and runs one owner-approved bootstrap change.
- [Recover state offline](apps/cli/README.md#recover-bootstrap-state-from-r2). Keep an independent head digest and the seed escrow separate from storage access. Test recovery before relying on it.
- [Trace a transition](docs/architecture/10-state-machines.md). A stopped apply can leave infrastructure changed even when no checkpoint arrived.

## Try it locally

Use Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and a trusted local [mkcert](https://github.com/FiloSottile/mkcert) installation. The verification scripts also use curl and unzip.

```sh
npx @terroir-infra/cli@0.0.2 local
```

Open the temporary owner link printed in the terminal. Create a remote workspace called `hello` in the default project. Keep the terminal open. The local service uses a new database, keys, identity and ports for each session. **Only use trusted code and synthetic data.** Terraform and providers run directly on your computer. Stopping the service discards the local state.

In an empty directory, save this as `main.tf`. Replace `PORT` with the port from the owner link.

```hcl
terraform {
  cloud {
    hostname     = "127.0.0.1:PORT"
    organization = "terroir"
    workspaces { name = "hello" }
  }
}

resource "terraform_data" "hello" {
  input = "Hello from Terroir"
}

output "message" {
  value = terraform_data.hello.output
}
```

Use a temporary home so the demo login stays separate from your normal Terraform credentials. Use the same browser as the owner link to confirm login.

```sh
(
  demo_home=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$demo_home"' EXIT
  export HOME="$demo_home"
  mkdir -m 700 "$HOME/.terraform.d" || exit 1
  unset TF_CLI_CONFIG_FILE TF_WORKSPACE TF_DATA_DIR
  terraform login 127.0.0.1:PORT &&
    terraform init &&
    terraform apply &&
    terraform output -raw message
)
```

Review the single addition and approve it. The output should read `Hello from Terroir`. Inspect the run and state history in the browser. Stop the server with Ctrl-C. Start in a new directory next time because the backend address and identity change.

## Develop

Read [Testing](docs/testing.md) and the [architecture overview](docs/architecture/README.md). Use one checkout per concurrent stack.

```sh
pnpm check
pnpm lint
pnpm test
pnpm build
pnpm integration node tests/state/check.ts
pnpm integration node tests/cli/check.ts remote
```

The last two commands start isolated local stacks. The CLI harness also accepts `login` and `local`. Keep hosted checks manual and scoped to disposable resources.

# A two-command Cloudflare install

**Accepted design for new installations.** These examples illustrate the design. Follow the [install guide](../../apps/docs/src/content/docs/start/install.md) for current commands and [release status](../../apps/docs/src/content/docs/reference/compatibility.md) for outstanding checks.

Make the first thing an owner edits a project or workspace. Let the installer deploy Terroir to the customer's Cloudflare account. Run Terraform inside Terroir from the first plan. The owner leaves with a working URL and a directory they can commit to a private repository. The authorized owner should be able to pick up from a fresh clone.

## What the install page would say

### 1. Choose a starting point

You need Node.js, a Cloudflare account with Workers, Workflows, Containers, D1, R2, Secrets Store and Zero Trust ready, an unused hostname in a zone you control, and an Access identity provider that reports MFA. For a permanent installation, have a recovery vault ready. Use the published version shown on the downloads page. Here, `0.0.1` is an example.

```sh
npx @terroir-infra/cli@0.0.1 init ./platform
```

```text
Where will Terroir live?     tf.example.org
Organization                 acme
First owner                  sam@example.org
Start with                   › One project and workspace    Empty    Small organization
Recovery                     › Infisical    Existing vault    Cloudflare only (trial)

Created ./platform
Edit platform/workspaces.tf or keep the starter as written.
```

Only the owner can sign in initially. You can add people later. The recovery choice controls where we keep the key that unlocks your encrypted state. Choose Infisical or your existing vault to keep a separate copy if you lose the Cloudflare secret. Only recovery administrators should be able to read it. Cloudflare alone cannot provide that backup.

### 2. Describe your team

Keep the starter or edit it. For example, add a second copy of the workspace module for production. Each workspace has its own state and approval history.

```hcl
resource "tfe_project" "apps" {
  organization = tfe_organization.this.name
  name         = "apps"
}

module "api_dev" {
  source    = "./modules/terroir-workspace"
  project   = tfe_project.apps
  name      = "api-dev"
  directory = "api/dev"
}
```

The starter runs Terraform remotely and waits for approval. The [small organization example](../../infra/examples/small-org.tf.example) also sets up a team, different development and production permissions, shared variables and a drift schedule.

### 3. Install and open Terroir

```sh
npx @terroir-infra/cli@0.0.1 install ./platform
```

Use the setup link to create a temporary Cloudflare token. Enter it at the hidden prompt. Authorize your recovery vault if you selected one. Review the account, hostname, owner and resources before creating anything. Revoke the token when prompted after deployment. Sign in as the owner when the browser opens. Review and approve the first Terraform plan there.

```text
✓ Installed Terroir at https://tf.example.org
✓ Saved the recovery key in Infisical
✓ Created apps / api-dev
✓ Your organization is managed in platform-bootstrap

Open https://tf.example.org
Next, commit ./platform to a private repository.
```

If interrupted, run the same install command again. It shows where you stopped. Once installed, edit the same Terraform files and run `npx @terroir-infra/cli@0.0.1 apply ./platform` to review the next change. Connect a protected GitHub branch when you want automation.

### Upgrades and automation

Use the target package version against the existing project. For example, once `0.0.2` is published, run the following command.

```sh
npx @terroir-infra/cli@0.0.2 upgrade ./platform
```

The CLI updates the bundled modules and pins, preserves the organization files and pauses for approval of the saved remote plan. See [upgrades](../../apps/docs/src/content/docs/operations/upgrade.md) for the separate approval option.

For a hosted or local agent, use the [agent brief](../../apps/docs/src/content/docs/start/agents.md). The trusted CLI supplies the instructions. The agent prepares the project, previews the account and files, and stops for authorization before deployment. The owner takes over for sign-in and approval.

---

## What makes this possible

The key change is where Terraform starts. The legacy [bootstrap root](../../infra/bootstrap/main.tf) provisions the service that will eventually store its own state. The [account token resource](../../infra/bootstrap/modules/account-token/main.tf) puts a Cloudflare write credential in that first state. Marking the [workspace variable](../../infra/bootstrap/org.tf) write-only protects only the second copy. [Terraform still persists sensitive resource attributes](https://developer.hashicorp.com/terraform/language/manage-sensitive-data). Wrapping those steps in one command would leave that problem intact.

**Give the CLI ownership of the Cloudflare installation. Give Terraform ownership of the organization.** This removes the local backend, state handoff, temporary Terroir setup token and standing Cloudflare credential from new bootstrap workspaces.

| Owner | Responsible for | What the operator maintains |
| --- | --- | --- |
| Installer, using the customer's Cloudflare account | Storage, Access, hostname, runtime secrets, database migrations, Workers, runner and gateway deployments | A small nonsecret installation file and release lock |
| Terroir | Initial owner, reserved project and workspace, run approvals, encrypted state and recovery records | Owner sign-in through Access |
| Terraform in `platform-bootstrap` | Adopt the installed organization, manage projects, teams, workspaces, grants, variables, schedules and later GitHub trust | Ordinary `.tf` files using `hashicorp/tfe` and bundled modules |

**Trade-off for review.** Cloudflare resources would no longer appear in the bootstrap Terraform plan. The CLI must show drift and reconcile its own resources during installs, upgrades and repairs. It must also support reviewed teardown. This changes [the current product scope](prd-1.0.md#3-a-usable-installation) and [the requirement to manage account tokens in Terraform](../architecture/09-implementation-contracts.md#ci-delegated-authority-and-bootstrap-r05-r16r24-r27r28-r33-r40r41). If Terraform ownership of the hosting stack is essential, keep it in a separate infrastructure root with an existing customer-managed remote backend and a trusted remote executor. That requires another system before Terroir can start. I would keep it off the default path.

### What init writes

`init` is offline once the package is available. Generate a random nonsecret installation ID, derive a valid resource prefix, and write the complete root immediately. No account mutation, secret generation or authentication. Allow flags for the same choices, including `--starter empty|workspace|small-org` and `--recovery infisical|external|file|cloudflare-only`. Ask for an Infisical project, environment and path only when selected. Suggest a path scoped to the installation.

```text
platform/
  workspaces.tf          # Start here. Add teams.tf or projects.tf as needed.
  terroir.json           # Host, org, owner, install ID, vault reference and account selection
  terroir.lock.json      # Exact release and artifact hashes
  backend.tf             # cloud {} pointing at platform-bootstrap from the start
  org.tf                 # Providers, organization import and reserved workspace reference
  release.tf             # Pinned service version
  modules/               # Bundled Terraform modules
  .terraform.lock.hcl    # Provider pins
  .terraformignore
  .gitignore
```

Keep installer inputs out of the Terraform upload. Generate required nonsecret HCL from them. Package only supported Terraform files and modules, show the upload list on request, and reject symlinks, credentials, backups and plans. Preserve user files on refresh. Reuse the [workspace module](../../infra/bootstrap/modules/terroir-workspace/main.tf) and [example](../../apps/docs/src/content/docs/start/organization.mdx). Generate the existing locals for GitHub rules and gateway grants empty by default. Keep automated bootstrap trust disabled until the first run completes.

### How install resumes

1. **Discover and preview.** Obtain a temporary Cloudflare credential in memory. Find the matching zone, account, Access team, identity provider and existing store. Ask only when ambiguous. Check entitlements, permissions, capacity and conflicts before writes. Offer a link to the exact missing prerequisite. Show the resolved identity, planned resources and any existing shared store. Confirm once. Pin the selection in the nonsecret config.
2. **Deploy.** Use the Cloudflare API and packaged `cf` tooling with the existing [Access rules](../../infra/bootstrap/modules/terroir-cloudflare/access.tf) and typed Worker configs. Create storage, configure Access, bind the vault secrets, migrate the database, deploy the private gateway, control plane and runner, then attach the domain. Wait for DNS and check the browser and machine paths automatically. If protection fails, close the new route and report the failed check. End deployment authority before running any user Terraform.
3. **Start the first run.** Open the Access sign-in page. Pair the CLI to the verified owner for this upload through a short-lived browser authorization. Create the reserved project and workspace once using their protected defaults. Reference them by ID in the generated root. Upload the reviewed configuration and open a normal remote run. The owner approves the exact plan. The first state is written directly to the final encrypted backend. No migration prompt, force push, local plan or backup.
4. **Finish.** Wait for the committed state, recovery marker and unlock. Queue a second normal run and expect no changes. Never approve unexpected changes automatically. Show the URL and next action. Keep detailed evidence in `status --json` and the audit log. A clean clone plus fresh authorization must suffice for `status`, `apply` and `upgrade`.

The first run needs a deliberate change to [management credential issuance](../../apps/control-plane/src/identity/credentials.ts). Today it requires a committed bootstrap state before the runner can get credentials. Add a one-time initial run bound to the verified owner, installation, empty reserved workspace, configuration digest and run ID. Issue read access for its live plan receipt and scoped writes only for its approved apply receipt. No team or organization token minting during setup. Keep other runs closed until publication. If the first apply partially commits, preserve its recovery fence and reconcile the actual head. Never reopen first-run authority merely because the state looks empty.

Record resource IDs and operation progress in the customer account, starting with a deterministic installation record in the directory database. Pin its identity to the reviewed config. Before the database exists, check for a name collision and stop on ambiguous creation. Serialize installs per installation. On rerun, compare the journal with actual resources, secret fingerprints and run receipts. Resume waits and safe reads. Never adopt by name alone, overwrite a key or replay an uncertain apply. For example, after a lost approval response, reopen the existing run. A completed install rerun returns its URL. Changes use an explicit apply or upgrade.

## Secrets and recovery

| Material | Handling |
| --- | --- |
| Cloudflare install or upgrade credential | Request fresh authority for each operation. Accept a short-lived token from a vault or hidden prompt. Keep it in memory, outside Terraform and the runner. Show expiry and any manual revocation still needed. |
| State recovery key (today's `pq-seed`) | Generate once in memory. Save and verify independent escrow first when selected. Bind the runtime copy through Cloudflare Secrets Store. Record only a public fingerprint and vault reference. |
| Link signing secret (`SIGNED_URL_HMAC_SECRET`) | Generate separately in memory and bind through Secrets Store. It authorizes temporary download links. Replacement invalidates existing links. It cannot restore state. |
| Owner and vault sessions | Use short-lived sessions in memory. Never run `terraform login` or persist a vault login on the owner's behalf. The service issues and revokes its own per-phase management tokens. |
| Future workspace secrets | Enter through a secret input or vault integration. Keep values out of starter HCL. User-defined Terraform resources can still store sensitive data in remote state. |

**Cloudflare Secrets Store** is the runtime vault in every mode. [Cloudflare currently allows one store per account](https://developers.cloudflare.com/secrets-store/manage-secrets/). Reuse it with installation-specific names. Never delete a shared store. The Terroir CLI should use the [management API](https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/) directly for secret values. The installed `cf` 1.1.0 create command takes a JSON body argument. Avoid putting secrets in argv or writing temporary JSON. Verify the bound key through the deployed service's public fingerprint. [Metadata access and Worker binding have different permissions](https://developers.cloudflare.com/secrets-store/access-control/).

**Infisical** adds independent recovery. Use a scoped session to [create](https://infisical.com/docs/api-reference/endpoints/secrets/create) the seed and [read it back](https://infisical.com/docs/api-reference/endpoints/secrets/read) to verify the fingerprint before the first encrypted write. If a response is lost, reconcile that exact path and fingerprint. Keep recovery access separate from storage credentials. Normal runs need neither Infisical access nor a standing Infisical client secret. Recovery also needs intact state objects, envelopes and independent evidence of the latest committed version. Add a remote recovery destination and a way to retain head receipts outside the service. Never silently download plaintext state during repair.

**Existing vault** lets teams use a remote vault they already operate. Offer a small adapter interface for creating a secret once and retrieving an exact version for verification or recovery. The owner chooses a trusted local helper outside the generated project. Exchange secret bytes through private process pipes. Never run a helper named by the cloned repository. Require a working adapter before offering this option. Ship Infisical first.

**Cloudflare only** is an explicit trial choice. [The management interface cannot show a saved secret value](https://developers.cloudflare.com/secrets-store/integrations/workers/). Losing the only seed makes state unrecoverable. Show that consequence before creation. This mode cannot meet the current independent escrow requirement. Do not present it as production-ready or promise a later export.

The explicit `file` recovery option is the sole exception for the seed. The operator supplies a protected destination outside the project at install time. Infisical remains the interactive default. Otherwise the no-local-storage goal covers files, command arguments, logs, caches and crash paths under installer control. The CLI handles credentials in process memory. Browser sessions and pre-existing credential stores have their own lifetimes. [A normal cf login saves credentials](https://developers.cloudflare.com/cf/get-started/), so avoid requiring it. Start with a temporary token and a direct setup link. Treat in-memory browser authorization with sufficient deployment scopes as a feasibility check. Never print a claim that an externally issued token was revoked just because the CLI exited.

## Published releases first

The legacy release signing key belonged to the publisher. Its private half signed the release manifest. The [legacy verification path](../../tools/bootstrap/runtime.ts) checks the public key on upgrade. The public key is safe to share. Pinning it independently helps detect a replacement publisher. It has no role in decrypting customer data or granting Cloudflare access.

Adopt the simpler trust model for new releases. Trust the chosen publisher and exact version. Publish a versioned manifest with SHA-256 digests for the CLI archive, deployment bundle, modules and runner image. For the new format, remove the custom Ed25519 signing step, PEM distribution, `TERROIR_RELEASE_KEY_FILE` and signing-key continuity check. Keep the existing artifact hashing, immutable versions and explicit upgrade review. Reject a changed digest for a locked version. Never resolve `latest` during install or resume.

The quickstart trusts npm to run the pinned CLI. The CLI checks the deployment payload before use and records hashes in the lock. A checksum delivered alongside a package detects mismatched bytes, but cannot authenticate a compromised publisher. Put the optional pre-execution download and SHA-256 check on the downloads page. Do not claim an already executing CLI verified itself before startup.

Publish prebuilt UI and Worker bundles. The [current runner](../../apps/control-plane/cloudflare.config.ts) uses Durable Object scheduling. [Cloudflare requires a digest in its own registry for that policy](https://developers.cloudflare.com/containers/guides/image-management/). Prove the CLI can copy the published image into the customer's registry without Docker or saved credentials and verify the destination before deploy. Until then, list Docker as a prerequisite. Keep source builds, pnpm and local Terraform off the published path.

**Separate page, “Install from source.”** Clone the repo at a chosen revision, build the CLI, bundles and runner with the pinned toolchain, and use the checkout as a local dependency. Feed the resulting manifest to the same installer. Record the commit and actual artifact hashes. Keep absolute checkout paths out of committed files. Never mix a local build with an implicit published fallback. Switching source is an explicit upgrade choice.

## Shipping the change

1. **Prove feasibility first.** Run a disposable first remote plan against an empty bootstrap workspace and verify owner approval, publication and zero drift. Separately prove the prebuilt deployment, registry copy and vault writes with no credential files. Use synthetic secrets and inspect child arguments, logs, temporary directories and home directories on success, interruption and failure.
2. **Ship new installs separately.** Update the product and architecture contracts on acceptance. Replace the install and migration sequence with the three sections above. Route the next page to organization examples. Put permissions, trust, manual checks and backup drills under Security and recovery. Keep diagnostics available on failure. Keep the source guide separate.
3. **Protect existing installs.** Recognize legacy receipts and leave their backend, escrow, signing pins and upgrade path intact. Never silently convert an existing installation. A future migration needs an explicit ownership transfer, revocation of old infrastructure credentials and verification against the existing state history.

**Acceptance test.** On a prepared account, an owner runs two commands, edits only organization resources if desired, confirms the deployment and approves one real plan. No manual ID lookup, key copying, DevTools, state migration or routine verification commands. Interrupt after vault creation, domain attachment and first approval. Resume without duplicating resources or applies. From another machine, clone the directory, add a workspace and complete an approved update and upgrade. Verify independent recovery with the original machine unavailable.

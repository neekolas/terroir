# Install Terroir

Use Terraform 1.17.3, Node 24.22.1, pnpm 10.33.4 and a working Linux amd64 container build. Run the pinned npm CLI. Confirm the exact release is published and signed before starting. Choose a dedicated Cloudflare account with Workers, D1, R2, Workflows, Containers, Secrets Store, Zero Trust, and a zone you administer. Use an unused hostname, a unique resource prefix and a configured Access IdP. Check for conflicting Access applications, Workers, routes, DNS records, database and bucket names before starting. The owner email must be under the control of the intended administrator. The default policy requires the IdP to send an MFA method.

**Treat anyone who can supply code to the bootstrap plan as an infrastructure administrator.** The Cloudflare infrastructure token is in Terraform state. Providers and arbitrary configuration can use it during planning, even before someone approves an apply. Keep Cloudflare account token administration out of this workspace. Restrict repository writes, branch protection, reviewers, third-party actions, provider locks and access to archives accordingly. Never run an untrusted PR with real credentials or bootstrap state. Use synthetic inputs for PR tests.

## Day zero

Work on encrypted storage. The Terraform root and its private sibling must be outside any existing Git repository or synced directory. Use a new destination. Run the commands from a trusted directory. Review the [template](main.tf) and run `npx @terroir-infra/cli@0.0.1 init --help` for prerequisites. The generated root contains local copies of the modules.

```sh
umask 077
platform="$HOME/platform-infra"
npx @terroir-infra/cli@0.0.1 init "$platform"
npx @terroir-infra/cli@0.0.1 status "$platform"
```

### Installer transitions

Use one operator at a time. `status` reads the configuration, Terraform backend, state and private receipts locally. It prints no credentials. The commands below perform their live checks each time. Never edit receipts to skip a check.

| Local evidence                          | Command and required result                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepared root                           | `infra` applies the reviewed infrastructure plan. Repeat to reconcile an interrupted apply.                                                                               |
| Local bindings                          | `seed` requires a clean infrastructure plan, unused Worker names and the escrow fingerprint.                                                                              |
| Seed upload acknowledged                | `deploy` requires unused Worker names. It checks [both deployments](https://developers.cloudflare.com/api/workers/methods/get/) and disabled fallback hosts and previews. |
| Private Workers deployed                | `domain` attaches DNS and runs `probe`. Retry `probe` during propagation.                                                                                                 |
| Domain attached                         | `org` repeats the public checks, authenticates and checks for an absent workspace. `revoke` ends boot access using an owner login.                                        |
| Expired, revoked or interrupted         | `org-owner` verifies the owner and an absent or matching empty workspace. It revokes boot access before the recovery apply.                                               |
| Organization applied                    | `cutover` checks the local state hash, a matching empty destination and owner revocation before starting migration.                                                       |
| Migration started                       | Resume under a fence if interrupted. Only `verify` may complete it.                                                                                                       |
| Managed                                 | Use `upgrade` to change versions. Use `release` or `gateway` under manual maintenance for same-version changes.                                                           |
| Managed without backup                  | The local state copy has been retired. Releases require the original organization digest and migration receipt. Initial verification is closed.                           |
| Uncertain write or conflicting evidence | Stop and reconcile. See recovery below.                                                                                                                                   |

### Choose the installation identity

The first `infra` apply records the account, zone, prefix, hostname, organization, owner email, Access team domain, IdP ID and Secrets Store selection in `terraform_data.installation_identity`. Confirm them before approving. Terraform carries the guard into the remote state at cutover. Changing any of these inputs later requires replacement, which fails planning before Access can drop the working owner. Restore the original inputs if Terraform reports **Instance cannot be destroyed** for this resource. Keep the guard in the configuration and state.

Keep the Worker settings unchanged from `seed` through migration. The installer checks them during the domain and organization plans. If the check fails, restore the seeded values, inspect `status`, then resume the indicated step. If `org.tf` is already active, follow [setup recovery](#recover-an-interrupted-setup). After verifying cutover, change the request limit, retention, apply timeout, approval timeout or comment requirement in the remote root and [deploy a release](#deploy-a-release-or-gateway-change) to activate them. The Access email domain and MFA policy take effect on apply. Verify the owner can meet any new policy with the configured IdP before applying.

### Provision the service

1. Escrow `$platform.private/pq-seed` in an independent offline vault. Record the printed public key SHA-256 separately. This 32-byte standard Base64 X-Wing seed never belongs in Terraform, logs, CLI arguments or Git. Store operator credentials, local state, plans, backups and the Worker secret file as secrets too.
2. Fill in the generated `installation.auto.tfvars` with non-secret values. The default Access policy admits the owner. Add an email domain only if all users in that domain may sign in. Before using team bindings configure your IdP to send group names in the signed [Access application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) under `custom.groups` or `groups`. Verify the array with a test account. Missing groups grant no membership. Use `existing_store_id` to reuse an account store. Preserve the seed binding through recovery. Only raise `max_body_bytes` above 99614720 after checking the zone and every proxy and setting `verified_body_limit_bytes` to the lowest measured limit. The default `run_retention_days` is 30. The application checks references before pruning. Blanket bucket expiry would put live plans and state at risk. Set `max_apply_minutes` (1–1440, default 120), `approval_timeout_days` (1–30, default 7) and `require_approval_comment` (default false) as needed. These settings take effect at deployment.
3. Supply a temporary operator `CLOUDFLARE_API_TOKEN` through the process environment. Use the chosen account only. It needs account token management, Access applications and policies, D1, R2, Secrets Store, Workers scripts, Containers and permission to attach the custom domain in the selected zone. Check the proposed permissions against the account's available permission groups. Inspect every interactive plan. The tool never auto-approves.
4. Run these commands in order. Substitute the saved **public** fingerprint. `infra` creates the persistent resources and Access apps before a route exists. `seed` creates the account secret through the HTTPS API. It never updates an existing value. A failed request with unknown outcome requires investigation before retry. `deploy` builds the web assets, applies the D1 migrations, deploys the empty private gateway, then the control plane with an HMAC key and a two-hour bootstrap credential hash. `domain` attaches the Worker after it exists. Cloudflare creates the DNS record.

```sh
npx @terroir-infra/cli@0.0.1 infra "$platform"
npx @terroir-infra/cli@0.0.1 seed "$platform" PUBLIC_SHA256
npx @terroir-infra/cli@0.0.1 deploy "$platform"
npx @terroir-infra/cli@0.0.1 domain "$platform"
```

5. From outside the zone run `npx @terroir-infra/cli@0.0.1 probe "$platform"`. It checks discovery, ping, invalid bearer rejection and anonymous redirects to the configured Access team for the UI, OAuth authorization, browser API and WebSocket path. Also test a real WebSocket upgrade. Verify owner sign-in. Discovery and ping must work without SSO. Confirm that machine API routes deny invalid credentials in the application. Check alternate public hosts and previews are disabled. Stop on any unexpected response. Follow [Access path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/).
6. Review `$platform.private/org.tf`. The service already knows its organization from the installation inputs. Terraform will bind that single organization to `tfe_organization.this` on the first apply. Keep the file in its private staging location until the `org` command. Leave GitHub trust off through cutover.
7. Optional. Replace the initial [workspaces.tf](workspaces.tf) in the root with the [three-workspace example](../examples/small-org.tf.example). Only do this after the domain is ready and before the first organization apply. Preserve any custom edits. Projects and teams reference the organization by name. Declare each workspace with `tfe_workspace` and `tfe_workspace_settings`. Set `project_id` to the project resource’s ID. The team grants reference the workspace IDs.

8. Activate the organization resources.

```sh
npx @terroir-infra/cli@0.0.1 org "$platform"
```

The installer moves [org.tf](org.tf) into place and initializes the local modules. Expect **one import and four creates** by default, or **one import and 19 creates** with the example. Investigate any update, destroy or unexpected organization before approving. The reserved resources are the bootstrap project, its workspace, settings and sensitive Cloudflare environment variable. The TFE variable is write-only. The original Cloudflare account token resource still contains its value in state.

The helper revokes the temporary bearer after a successful apply. To abandon setup before expiry, use `npx @terroir-infra/cli@0.0.1 revoke "$platform"`.

### A small organization

The example assumes one application infrastructure repository with three Terraform roots. Each workspace starts with remote execution on Terraform 1.17.3 and manual approval. Omit `directory` for a root at the top of its own repository.

| Project   | Workspace      | Directory  | Developers    | Drift check        |
| --------- | -------------- | ---------- | ------------- | ------------------ |
| `network` | `core-network` | `network`  | No team grant | Off                |
| `apps`    | `api-dev`      | `api/dev`  | Write         | Off                |
| `apps`    | `api-prod`     | `api/prod` | Read          | Daily at 06:00 UTC |

The `developers` team starts empty. Add members in Permissions or bind a signed group from Access. Both app workspaces inherit `AWS_REGION=us-west-2`. This sets a default region and grants no cloud credentials. GitHub jobs require their own [per-workspace rules](../../actions/README.md). Keep platform code and permissions separate. The [root](org.tf) defines `platform-bootstrap` separately. See [resource references and workspace GitHub trust](../examples/README.md).

### Identify the owner login

When Terraform opens **Connect Terraform CLI?**, check the organization, email and `owner` role. Note the public label, such as `Terraform CLI · 12AB-34CD-56EF`, before choosing **Authorize CLI**.

When finished, find the exact label under **API tokens → Personal**. If the label appears twice, match the `at-` ID under the description to **Target** on the corresponding `auth.cli_login` event in **Audit log**. Stop if you cannot identify the login. Choose **Revoke** on the matching row and check the label and ID in the confirmation. The installer’s `revoke` command only ends setup access. `terraform logout` only removes a local copy.

### Recover an interrupted setup

- If the infrastructure token is disabled or its value is missing, check `status` before changing anything. Cloudflare [shows the value once](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/). Importing token metadata cannot restore it. Follow the [replacement procedure for your phase](#replace-an-infrastructure-token). Once the organization is applied, preserve the exact local state through verification.
- A `seed.pending` file means the creation result is uncertain. Check the account, store, secret name, audit log and request outcome. Metadata alone cannot prove a secret value. If creation demonstrably failed without a write, archive the pending file outside the installer and retry with the original escrowed fingerprint. If the exact write is independently confirmed, rename the pending file to `seeded`. Otherwise stop. Never replace a key to clear this error.
- A `worker.pending.json` file means the initial upload may have succeeded. Inspect D1 migration history, Worker versions, deployment events, secrets, bindings and fallback host settings. If both deployments are proven complete for this attempt, rename the pending file to `worker.json` and continue with `domain`. If neither upload ran and no credential was installed, archive the pending file and `boot` securely before retrying. For a partial rollout keep the route closed and reconcile the missing deployment with the original secret file. Never enable another bootstrap credential on an existing service.
- An interrupted organization apply can leave resources outside Terraform state. Reconcile those resources and review the next plan before continuing with `org-owner`. Only a successful apply records the local state digest in `org.sha256`.
- If setup succeeded but the revocation response was lost or an owner already revoked the credential, proceed to cutover. It confirms revocation as an owner, independently of the local receipt.
- If the two-hour credential expired or was revoked before the organization apply finished, inspect local state and reconcile any partial changes. The helper stops a new `org` apply with less than five minutes left. With the temporary Cloudflare operator credential still available, run `npx @terroir-infra/cli@0.0.1 org-owner "$platform"`. This uses an owner login to revoke day-zero access before the interactive organization apply. No bootstrap credential is renewed. Only use this recovery path before migration starts.
- The installer creates an isolated login directory. It expects `$platform.private` and its `.terraform.d` directory to be private to the operator (0700), with a private credentials file (0600). Inspect any unexpected ownership or links before continuing. If the isolated login is stale or belongs to a member, run `HOME="$platform.private" terraform login tf.example.org` with the installation hostname and sign in as the owner. Confirm the owner identity before authorizing. Revoke any superseded login in Terroir.

After a successful organization apply revoke the temporary Cloudflare operator token at its issuer and remove it from the environment.

## Migrate once

Keep writers fenced. Start with the original local state and an empty remote workspace. Cutover uses an [isolated owner login](#identify-the-owner-login), confirms day-zero revocation on the server, checks workspace identity and an absent state head, saves a private backup and writes the cloud backend. Review the interactive Terraform migration prompt. Stop on an existing destination state or any unexpected migration. Never force-copy over another head.

```sh
unset CLOUDFLARE_API_TOKEN
npx @terroir-infra/cli@0.0.1 cutover "$platform"
npx @terroir-infra/cli@0.0.1 verify "$platform"
```

On an empty destination [Terraform 1.17.3 creates a new cloud lineage at serial 1](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L179-L201). The helper accepts this transition only for the first migration. It requires a single finalized version with its recovery marker published. It compares all state content apart from lineage and serial, treating Terraform’s check maps as unordered. It records both lineages, serials, SHA-256 digests and the cloud version ID in `$platform.private/migration.json`. Run `verify` again before other writes. It requires the same receipt and initial state. Use the new cloud identity for all subsequent operations. Never apply the first-migration exception to a restore or subsequent migration.

The first copy logs `state.force-push`. Even after [interactive confirmation](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/command/meta_backend_migrate.go#L410-L440), Terraform [sets the force flag for migration](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/states/statemgr/migrate.go#L54-L60) and [sends it to the cloud backend](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/state.go#L200-L220). Match the entry to the owner, workspace and serial 1. Do not use `-force-copy`. Later managed token replacements use ordinary locked state pushes. Stop on any additional force entry.

If interrupted after backend substitution, inspect both heads under a fence before resuming `terraform init -lockfile=readonly` in the generated root with `HOME="$platform.private"`. The original backend file and backup are in that private directory. Never restart the installation to recover a partial migration.

### Verify self-management

Keep other writers fenced. Check the live head, recovery marker and [offline recovery](#lockout). Audit the files that will be uploaded from the generated root. Include `installation.auto.tfvars`, `backend.tf`, `workspaces.tf`, `release.tf`, the inline modules, `.terraformignore` and the provider lock. Exclude all private paths, state, backups, plans, CLI credentials and logs.

Use the isolated owner login to start a normal remote run. A plain `terraform plan` would request a speculative run, which this workspace denies. Use the operator shell with `platform` set to the installation root.

```sh
env -i PATH="$PATH" HOME="$platform.private" CHECKPOINT_DISABLE=1 \
  terraform -chdir="$platform" apply
```

Expect zero changes and no approval prompt. Stop and investigate any proposed change. Never pass `-auto-approve` or supply a management token for this run.

Keep the operator root, independent key escrow and encrypted copies of the private receipts (`seeded`, `backend.tf`, `org.sha256`, `migration.json` and `release.json`). After verifying the live head, recovery marker, offline recovery and zero-change run, you can remove `$platform.private/before.tfstate` and retire local state backups. Preserve the initialized backend metadata in `$platform/.terraform`. Releases require `org.sha256` to match `migration.json`. If the local backup is present its digest must match too. The installer verifies the original version and current head online.

Commit the reviewed generated root. Before the first automated run, configure protection for its repository, workflow and environment. Uncomment the `main` entry in `local.bootstrap_github` in `workspaces.tf`. Set the repository, both numeric IDs, workflow filename and protected environment. Review and merge that configuration with the push job still disabled. From the reviewed revision, repeat the command above. Expect only the `platform-bootstrap/main` queue grant. Review the linked run and approve that exact change as an owner in Terroir. Run the command once more and verify zero changes before enabling the push job. Revoke the isolated owner login when finished.

## Day two

- Require reviewed protected merges and trusted workflows. See the [Actions examples](../../actions/README.md) for branch, environment and CODEOWNERS controls. Use only the protected main push job with the exact queue grant in `workspaces.tf`. Set its environment to match. The job uploads a normal configuration and ends after reporting a plan. An owner must approve the exact run in Terroir. Disable PR exchange, speculation, unattended triggers and auto-apply for this workspace. Confirm an initial zero-diff run under the new identity before admitting writes.
- The runner supplies a short-lived management credential through `TF_VAR_management_token` for each phase. Keep it out of workspace variables. Terraform uses an ephemeral value for the provider configurations. The admitted plan has read-only Terroir access. The separate Cloudflare infrastructure credential can still write. Do not share bootstrap outputs or state with other workspaces.
- For changes to `tfe_team_token` or `tfe_organization_token`, an owner must select **Allow this apply to manage team and organization tokens** when confirming the plan. The checkbox starts clear. Leave it clear for all other work. The API equivalent is a top-level `"manage-tokens": true` in the body of `POST /api/v2/runs/:id/actions/apply`, using an owner credential with token management permission. A stock CLI confirmation omits this extension. The audit record includes the choice. It applies only to this approval. The provider stores newly issued secrets in state. It can fail partway through a change if a required permission is missing.
- The infrastructure token uses Workers Scripts Read for domain refresh and Account API Tokens Read for [token metadata](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/get/) and [permission group lookup](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/subresources/permission_groups/methods/list/). An operator must handle Worker write access and account token changes. For optional release automation initialize the independent `release/` Terraform root locally. Supply `account_id` and `prefix`. Secure its separate state and deliver the sensitive `deploy_token` directly to the release secret manager. Never inject this token into a runner. Attaching a Worker secret binding requires [Secrets Store Edit](https://developers.cloudflare.com/secrets-store/access-control/).
- Use `terraform output -json bindings` for the exact environment mapping. A Terraform apply alone does not deploy code.
- The [AWS and Google Cloud roots](../examples/README.md#grant-access-to-a-cloud-provider) create separate plan and apply identities. Each AWS workspace module references the same provider for its issuer. Use a separate trusted IAM root, the deployed gateway **Worker ID**, the exact organization, project and workspace names, and a unique prefix. Pass the literal project name to every module. The modules encode spaces as dots only in the audience because project names exclude dots. Attach least-privilege cloud permissions separately. Copy approved phases of the resulting `grants` output to a [workspace grant module](../examples/cloud-grant.tf.example). Combine both provider fields under the same phase when needed. Set `local.gateway_grants` in `workspaces.tf` to the [approved grant lists](../examples/README.md#grant-access-to-a-cloud-provider). Keep a single AWS provider per issuer. Omit a phase to deny it.

### Deploy a release or gateway change

Use the verified operator root and its private receipts. Refresh the [isolated owner login](#identify-the-owner-login) with `HOME="$platform.private" terraform login tf.example.org` for the installation hostname. Supply the separate release token as `CLOUDFLARE_API_TOKEN`. Keep this credential outside the bootstrap workspace.

If the cloud backend metadata was lost after a verified migration, restore the reviewed root and its private receipts. Confirm the original cloud workspace and current head under a fence. With no local state present, run `HOME="$platform.private" terraform -chdir="$platform" init -lockfile=readonly`. Stop on any migration prompt. Confirm `status` reports a managed installation before proceeding.

**Version upgrade.** Pause platform automation and resolve outstanding approvals or uncertain applies. Select a published release, keeping the same CLI pin throughout. The CLI owns maintenance. It drains writers, deploys the core, then uses one bootstrap run against the updated API. Keep the normal backend throughout. The CLI deploys the private gateway using the committed `gateway_manifest` after the run. Verify each cloud exchange before enabling grants. Review the target files and the remote plan separately.

```sh
target=0.0.2  # Example only. Choose a published target.
npx "@terroir-infra/cli@$target" upgrade "$platform" --dry-run
npx "@terroir-infra/cli@$target" upgrade "$platform"
# When approval is requested, substitute the exact reviewed run ID.
npx "@terroir-infra/cli@$target" upgrade "$platform" --resume --approve run-REPLACE
```

If interrupted, keep maintenance enabled. Check the last confirmed operation before resuming with `npx "@terroir-infra/cli@$target" upgrade "$platform" --resume`. Never repeat a possibly running apply. See the [upgrade guide](../../apps/docs/src/content/docs/operations/upgrade.md) for recovery. Review and commit the updated release files after verification. Keep operator settings in `workspaces.tf`, `installation.auto.tfvars` and separate configuration files. The CLI owns the bundled modules, provider lock and generated release templates.

**Same-version change.** Use the installed version of the CLI. [Enable maintenance](../../apps/control-plane/MAINTENANCE.md) as a human owner, wait for all workspaces to drain and keep admission closed through verification.

- `npx @terroir-infra/cli@0.0.1 release "$platform"` builds the UI, applies pending D1 migrations and deploys the control plane and runner image. It uses the current Terraform settings and retains existing Worker secrets without another bootstrap upload.
- For a gateway update, inspect `HOME="$platform.private" terraform -chdir="$platform" output -json gateway_manifest` and revoke all existing grants first. `npx @terroir-infra/cli@0.0.1 gateway "$platform"` deploys the manifest and checks the reported digest. Compare `npx @terroir-infra/cli@0.0.1 gateway-digest "$platform.private/gateway.json"` independently. An owner must verify a live exchange before enabling each grant. Do not reuse issued credentials after revocation.

If any result is uncertain, leave maintenance enabled. Inspect migration history, deployed versions and rollout status before retrying. Check active bindings, Access behavior and the runner image before reopening admission. Revoke the isolated owner login and clear the release environment.

## Hand over ownership

Terroir v1 has one owner email per installation. An Access login for another email or an organization admin role cannot approve bootstrap changes or perform owner maintenance. The directory also binds each active email to its signed IdP subject. Changing the subject behind the existing email can prevent sign-in.

There is no supported in-place owner rotation. To hand over to a different owner, keep the current owner's account and Access policy working throughout the move.

1. Verify the current owner can sign in, reach the maintenance API and recover state. Retain independent Cloudflare operator access. If already locked out, restore the original IdP identity and Access policy first.
2. Set up a separate installation with a unique prefix and hostname, its own seed and the new owner. Have that person complete a fresh browser login and `terraform login`. Check that `GET /api/v2/account/details` reports `data.attributes.owner = true` and prove owner approval and recovery on the destination.
3. Plan any tenant migration separately. Fence writes before transferring a workspace and reconcile its state and permissions before switching clients. Never copy the old bootstrap state or private receipts onto the new installation. Keep the source owner authorized until the destination works and every transferred workspace is verified. Stop and retain the source if any check fails.

## Replace an infrastructure token

Always use a separate, temporary operator credential with account token administration. Do not grant this permission to the runner.

The selected token must be active and have its original value in protected state. This check cannot prove the value still works after an external rotation. Verify the replacement before retiring a working token.

1. Fence writers, drain active runs and preserve the current state. If a token was compromised, revoke it immediately and investigate any other tokens issued with its authority. Use the lockout procedure below if necessary.
2. Check `npx @terroir-infra/cli@0.0.1 status "$platform"`. Choose the state to repair before changing a file. Never edit a receipt to admit a command.
   - **Before the organization apply succeeds**, keep the original local backend and use the next permitted installer apply. Before seeding use `infra` and require a clean plan before `seed`. After seeding the next apply is `domain` once the private Workers are deployed. After domain attachment use `org` or, for a partial apply, reconcile the changes and use `org-owner`. The installer supplies Terroir credentials. Resolve any uncertain write first.
   - **Applied or migrating**, leave the root, local state and `org.sha256` unchanged. Keep other writers stopped. [Migrate and verify the original copy](#migrate-once) with the isolated owner login. These steps do not require a working infrastructure token. If migration already started, resume it under the same checks. A changed local digest or uncertain destination requires reconciliation. Do not run another local apply or force the transfer. Once `managed`, repair the cloud state as described below **before** the first remote plan.
   - **Managed**, prepare an isolated local backend with a protected copy of the verified **current cloud head** and reviewed configuration. Keep the original operator root and initial migration backup intact. Use an independent Cloudflare operator token and an owner credential for `TF_VAR_management_token`. Never give these to the remote executor.
3. Identify the exact account and token ID. Stop on ambiguous ownership.
   - For a tracked token that still exists, even if disabled or missing its value, copy the `management` module block in [the Cloudflare module](modules/terroir-cloudflare/main.tf). Give the new module and token distinct names. Keep the same permissions. Point `local.token_source` to the new module.
   - For a deleted, expired or untracked token, independently confirm revocation and removal first. Keep the original module address for the replacement.
4. Review one intended token creation and a write-only workspace variable update if the variable exists. During initial setup also review the expected additions for the installer step. Stop on unrelated changes. Use the installer before the organization apply succeeds. For a managed installation, apply in the isolated local backend and reconcile the updated state under lock using the same cloud lineage, an advancing serial and the previously confirmed destination head. Keep the reviewed configuration in sync.
5. Verify a zero-change run using the replacement. If it fails, keep the fence and repair the variable with the independent operator session. If a separate old token remains, revoke it externally. Remove only its retired module and state binding after verifying the exact ID and revocation. Recheck the plan before reopening the queue. Revoke the temporary operator credential once the operation is complete.

If an emergency repair changed a bundled module, reconcile the surviving resources with the original addresses and settings under the same fence. Restore the released module files and require a clean plan before the next upgrade. The CLI rejects local edits to managed files. Never change the release receipt to bypass the check.

For a release token, use the [separate release root](release/main.tf) and its own local state. Follow the same selection and revocation rules with the `release` module and `local.token_source`. Deliver the replacement to the release secret manager and verify it there. Keep release credentials outside the bootstrap workspace.

## Lockout

Follow the [recovery contract](../../docs/architecture/09-implementation-contracts.md). Fence all writers independently. Establish a proven committed version and digest using receipts, audit and authenticated markers. Stop on publication lag or ambiguity. Use a verified, locally available copy of the CLI with a read-only R2 credential, escrowed seed and a new private output path.

```sh
npx @terroir-infra/cli@0.0.1 pull-state --account-id "$ACCOUNT" --bucket "$STATE_BUCKET_NAME" \
  --workspace-id "$WORKSPACE_ID" --version-id "$VERSION_ID" --sha256 "$SHA256" \
  --pq-seed-file "$SEED_FILE" --out "$PROTECTED_COPY" --writers-fenced
```

Repair a copy in a fresh local backend. Never write to immutable source objects. Reconcile the remote lineage, serial and receipt under lock. Use normal locked state import or push only after reconciliation. Verify recovery evidence and a zero-change plan before reopening the queue.

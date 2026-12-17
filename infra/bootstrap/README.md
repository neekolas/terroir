# Install Terroir

Use a trusted checkout, Terraform 1.17.3, Node 24, the frozen pnpm install and a working Linux amd64 container build. Choose a dedicated Cloudflare account with Workers, D1, R2, Workflows, Containers, Secrets Store, Zero Trust, and a zone you administer. Use an unused hostname, a unique resource prefix and a configured Access IdP. Check for conflicting Access applications, Workers, routes, DNS records, database and bucket names before starting. The owner email must be under the control of the intended administrator. The default policy requires the IdP to send an MFA method.

**Treat anyone who can supply code to the bootstrap plan as an infrastructure administrator.** The Cloudflare infrastructure token is in Terraform state. Providers and arbitrary configuration can use it during planning, even before someone approves an apply. Account token administration can confer wider authority. Restrict repository writes, branch protection, reviewers, third-party actions, provider locks and access to archives accordingly. Never run an untrusted PR with real credentials or bootstrap state. Use synthetic inputs for PR tests.

## Day zero

Work on encrypted storage. The Terraform root and its private sibling must be outside any existing Git repository or synced directory. Use a new destination. The commands below start in the Terroir checkout. Review the template before initializing. The generated root contains local copies of the modules.

```sh
umask 077
platform="$HOME/platform-infra"
bootstrap="$PWD/tools/bootstrap/index.ts"
node "$bootstrap" init "$platform"
```

1. Escrow `$platform.private/pq-seed` in an independent offline vault. Record the printed public key SHA-256 separately. This 32-byte standard Base64 X-Wing seed never belongs in Terraform, logs, CLI arguments or Git. Store operator credentials, local state, plans, backups and the Worker secret file as secrets too.
2. Fill in the generated `installation.auto.tfvars` with non-secret values. The default Access policy admits the owner. Add an email domain only if all users in that domain may sign in. Use `existing_store_id` to reuse an account store. Preserve the seed binding through recovery. Only raise `max_body_bytes` above 99614720 after checking the zone and every proxy and setting `verified_body_limit_bytes` to the lowest measured limit. The default `run_retention_days` is 30. The application checks references before pruning. Blanket bucket expiry would put live plans and state at risk.
3. Supply a temporary operator `CLOUDFLARE_API_TOKEN` through the process environment. Use the chosen account only. It needs account token management, Access applications and policies, D1, R2, Secrets Store, Workers scripts, Containers and permission to attach the custom domain in the selected zone. Check the proposed permissions against the account's available permission groups. Inspect every interactive plan. The tool never auto-approves.
4. Run these commands in order. Substitute the saved **public** fingerprint. `infra` creates the persistent resources and Access apps before a route exists. `seed` creates the account secret through the HTTPS API. It never updates an existing value. A failed request with unknown outcome requires investigation before retry. `deploy` builds the web assets, applies the D1 migrations, deploys the empty private gateway, then the control plane with an HMAC key and a two-hour bootstrap credential hash. `domain` attaches the Worker after it exists. Cloudflare creates the DNS record.

```sh
node "$bootstrap" infra "$platform"
node "$bootstrap" seed "$platform" PUBLIC_SHA256
node "$bootstrap" deploy "$platform"
node "$bootstrap" domain "$platform"
```

5. Verify from outside the zone that anonymous UI, OAuth authorization, browser APIs and WebSockets require Access. Verify owner sign-in. Discovery and ping must work without SSO. Confirm that machine API routes deny invalid credentials in the application. Check alternate public hosts and previews are disabled. Stop on any unexpected response. Follow [Access path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/).
6. Review `$platform.private/org.tf` before enabling it. Leave automated trust disabled through migration. Then run the following command.

```sh
node "$bootstrap" org "$platform"
```

This adds `org.tf` and configures the live service using the official TFE provider and scoped admin APIs. It creates the reserved project, workspace and sensitive Cloudflare environment variable. The TFE variable is write-only. The original Cloudflare account token resource still contains its value in state. The helper revokes the bootstrap bearer after a successful apply. To abandon setup before expiry, use `node "$bootstrap" revoke "$platform"`. If revocation fails, check the server's revocation record and use an owner session to revoke. Inspect partial changes before retrying. Revoke the temporary Cloudflare operator token at its issuer and remove it from the environment.

## Migrate once

Keep writers fenced. Start with the original local state and an empty remote workspace. Cutover performs owner login using an isolated Terraform home, checks workspace identity and an absent state head, saves a private backup and writes the cloud backend. Review the interactive Terraform migration prompt. Stop on an existing destination state or any unexpected migration. Never force-copy over another head.

```sh
unset CLOUDFLARE_API_TOKEN
node "$bootstrap" cutover "$platform"
node "$bootstrap" verify "$platform"
```

The verifier compares lineage, nondecreasing serial, resources and outputs. Preserve the backup and local state files until the live head, recovery marker, offline recovery and a zero-change normal remote plan have all been checked. If interrupted after backend substitution, inspect both heads under a fence before resuming `terraform init` with `HOME="$platform.private"`. The original backend file and backup are in that private directory. Never restart the installation to recover a partial migration.

Commit the generated root only after auditing the file list. Include `installation.auto.tfvars`, `backend.tf`, the inline modules and the provider lock. Exclude all private paths, state, backups, plans, CLI credentials and logs. Revoke the isolated owner login when finished.

## Day two

- Require reviewed protected merges and trusted workflows. See the [Actions examples](../../actions/README.md) for branch, environment and CODEOWNERS controls. Use only the protected main push job with the exact queue grant in `org.tf`. Set its environment to match. The job uploads a normal configuration and ends after reporting a plan. An owner must approve the exact run in Terroir. Disable PR exchange, speculation, unattended triggers and auto-apply for this workspace. Confirm an initial zero-diff run under the new identity before admitting writes.
- The runner supplies short-lived management credentials in `TFE_TOKEN` and `TF_VAR_management_token` for each phase. Keep them out of workspace variables. Terraform uses an ephemeral value for the provider configurations. The admitted plan has read-only Terroir access. The separate Cloudflare infrastructure credential can still write. Do not share bootstrap outputs or state with other workspaces.
- The control-plane infrastructure token uses Workers Scripts Read for domain refresh. An operator must handle domain changes requiring Worker write access. For optional release automation initialize the independent `release/` Terraform root locally. Supply `account_id` and `prefix`. Secure its separate state and deliver the sensitive `deploy_token` directly to the release secret manager. Never inject this token into a runner. Attaching a Worker secret binding requires [Secrets Store Edit](https://developers.cloudflare.com/secrets-store/access-control/).
- Worker deployments use `terraform output -json bindings` as the exact environment mapping. Drain mutations first. Supply release credentials separately, retain Worker secrets, use production mode and disable provisioning, public fallback hosts and previews. Check the active bindings before resuming. A Terraform apply alone does not deploy code.
- The optional AWS and GCP modules create split trust for a single workspace. Use a separate trusted IAM root, the deployed gateway **Worker ID**, the exact organization, project and workspace names, and a unique prefix. Attach least-privilege cloud permissions separately. Add the resulting `grants` entries to the org module. For two providers combine their fields under each workspace/phase key. Keep a single AWS provider per issuer. Omit a phase to deny it.
- Revoke old grants before a manifest change. Inspect `terraform output -json gateway_manifest`. With the isolated owner login and a deploy token, `node "$bootstrap" gateway "$platform"` deploys it. Compare `node apps/oidc-gateway/digest.ts "$platform.private/gateway.json"` to the deployed digest. An owner must verify a live exchange before enabling each grant. Do not reuse issued credentials after revocation.

## Lockout

Follow the [recovery contract](../../docs/architecture/09-implementation-contracts.md). Fence all writers independently. Establish a proven committed version and digest using receipts, audit and authenticated markers. Stop on publication lag or ambiguity. Use the offline CLI from the trusted checkout with a read-only R2 credential, escrowed seed and a new private output path.

```sh
node apps/cli/src/recovery.ts pull-state --account-id "$ACCOUNT" --bucket "$STATE_BUCKET_NAME" \
  --workspace-id "$WORKSPACE_ID" --version-id "$VERSION_ID" --sha256 "$SHA256" \
  --pq-seed-file "$SEED_FILE" --out "$PROTECTED_COPY" --writers-fenced
```

Repair a copy in a fresh local backend. Never write to immutable source objects. Reconcile the remote lineage, serial and receipt under lock. Use normal locked state import or push only after reconciliation. Verify recovery evidence and a zero-change plan before reopening the queue.

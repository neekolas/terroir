# Terroir CLI

Install and upgrade a self-hosted Terroir service. Recover state from the operator machine even if the service is unavailable.

Use Node 24.22.1 or later. Pick an exact [published release](https://github.com/neekolas/terroir/releases). The commands below require that release to be available on npm.

```sh
npx @terroir-infra/cli@0.0.1 --help
pnpm dlx @terroir-infra/cli@0.0.1 help upgrade
```

## First installation

[Prepare your Cloudflare account and vault](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/reference/setup.md). By default, `init` uses your account ID and a temporary API token to read your existing `workers.dev` subdomain. To use a custom domain, replace `--account "$CLOUDFLARE_ACCOUNT_ID"` with `--hostname tf.example.org` in the `init` command. That option works offline. Both choices need a token for `install`.

Choose an unused path. Edit `workspaces.tf` between the commands or keep the generated starter. Use a private folder on encrypted storage for the plaintext recovery key.

**Cloudflare Zero Trust is required.** [Configure login](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/start/login.md), set the account and provider IDs, and test the owner's login before initialization.

```sh
npx @terroir-infra/cli@0.0.1 check-login --account "$CLOUDFLARE_ACCOUNT_ID" --idp "$IDP_ID"
mkdir -p -m 700 ~/.terroir
npx @terroir-infra/cli@0.0.1 init ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --org acme --owner sam@example.org --idp "$IDP_ID" --recovery file
npx @terroir-infra/cli@0.0.1 install ./plans/terroir --account "$CLOUDFLARE_ACCOUNT_ID" --recovery-dir ~/.terroir
```

Review the deployment and approve the first remote plan as the organization owner. Commit the reviewed project to a private repository. Run `apply ./plans/terroir` for later organization changes. For setup from another machine, follow the [agent guide](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/start/agents.md). For a root with a `.private` sibling, follow the [legacy procedures](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/operations/legacy.md).

## Upgrade

Run the **target** release against the reviewed platform root. Start with `upgrade ./plans/terroir --dry-run`. Review the [upgrade guide](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/operations/upgrade.md) before entering maintenance. The owner approves the exact bootstrap run through the CLI.

Use `--help` on any command. With `--json`, check `phase`, `desired`, `running`, `blockers` and `nextCommand`. Exit codes are 0 for success, 1 for failure, 2 for usage and 3 for a blocked operation or pending approval.

## Recover bootstrap state from R2

Use [vault recovery](https://github.com/neekolas/terroir/blob/main/apps/docs/src/content/docs/operations/backup.md#recover-offline-from-r2) for the current installer. Verify the latest committed state against independent evidence, fence writers and use a trusted destination that keeps plaintext out of local storage. The default `cloudflare-only` mode has no independent recovery key. Choose `infisical`, `external` or `file` at initialization for offline recovery.

## Protected file recovery

This alternative is for legacy installations or deliberate recovery to a private filesystem.

Use this command when the control plane is unavailable. It reads the production state bucket through the R2 S3 API and writes one protected local copy. It has no write path to R2. Local development uses a different storage format.

1. Fence all writers outside the unavailable service. Stop runners, block new dispatch, revoke outstanding credentials or wait out their validity, and verify there are no active writers. Keep this fence through repair. The `--writers-fenced` flag records your assertion in the command. It cannot impose or check the fence.
2. Identify the last confirmed version and its lowercase SHA-256 from independently retained commit receipts and audit history. Check pending checkpoints, interrupted applies and publication lag against the last confirmed head. If anything is uncertain, reconcile the outbox or inspect the exact pending candidate under the fence. Stop until you can prove the head. A bucket listing alone cannot prove that the newest receipts and their objects still exist.
3. Use a trusted host, a private directory on an encrypted volume and the reviewed CLI version. Verify the escrowed seed against the recorded bootstrap key fingerprint. Supply the original 32-byte seed as canonical standard Base64 in a private regular file (0400 or 0600). Keep it outside all repositories. Never put it in a command argument, shell history, log or Terraform variable.

```sh
npx @terroir-infra/cli@0.0.1 fingerprint --pq-seed-file "$PRIVATE_DIR/seed.b64"
```

Provide read-only list and object access scoped to the state bucket through `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and, for temporary credentials, `R2_SESSION_TOKEN`. Use an isolated shell with debug tracing off. Choose a new output path in the private directory.

```sh
npx @terroir-infra/cli@0.0.1 pull-state \
  --account-id "$ACCOUNT_ID" --bucket "$STATE_BUCKET_NAME" \
  --workspace-id "$WORKSPACE_ID" --version-id "$PROVEN_VERSION_ID" \
  --sha256 "$PROVEN_SHA256" --pq-seed-file "$PRIVATE_DIR/seed.b64" \
  --out "$PRIVATE_DIR/terraform.tfstate" --writers-fenced
```

The default state size limit is 95 MiB (99,614,720 bytes). For a larger verified installation, pass `--max-body-bytes` with the trusted `max_body_bytes` value used when the state was written. For example, `--max-body-bytes 134217728` sets 128 MiB. Both paths allow 16 extra bytes for serial growth on rollback. Reserve enough private disk space for the entire state.

Recovery, rollback and normal state writes accept up to 128 levels of JSON nesting. Each decoded object key and each numeric literal may contain up to 24,576 UTF-16 code units. These limits are independent of the transfer size and chunk boundaries. Provider string values stream separately.

### How recovery decides to publish

| Step                     | Evidence required to proceed                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prove the head           | The complete commit chain ends at the independent version and SHA-256. All checkpoint receipts agree with their markers. Every other upload has an authenticated outcome.                      |
| Open the state           | The key envelope identifies that exact bucket and object. Its digest matches the head and its size fits the limit.                                                                             |
| Stage the bytes          | Stream the original bytes into a new private file alongside the destination. Validate UTF-8 and JSON incrementally. Preserve large provider values without parsing them as JavaScript numbers. |
| Verify the complete file | The exact byte count, SHA-256, MD5, state format version, lineage and serial must agree. Truncation and duplicate identity fields fail verification.                                           |
| Publish                  | Sync the file, then create the destination using a hard link. An existing destination stops publication and remains unchanged.                                                                 |

The command removes its temporary file on normal completion or error. A crash can leave an incomplete private file. Inspect the private directory and retain or securely dispose of files according to your recovery procedure. Never promote a leftover temporary file.

A crash can leave a reserved key without a state body. The CLI requires authenticated refusal metadata or an authenticated `abort.json` from the workspace for an uncommitted upload. An abort must match the exact object and the reserved digest if a key envelope exists. A late upload cannot become the head. Missing or conflicting evidence stops recovery. Reconcile the pending ticket and publication records under the fence. Never delete an orphan or manufacture a marker to make recovery pass.

Preserve the verified copy and use a separate local backend for repair. Never point a writable backend at a historical object. Reconcile changes with actual infrastructure. Before cutover, compare lineage and serial to the current head. For a populated destination use a normal locked import or state push. Verify a zero-diff plan before restoring write access. Revoke emergency credentials and record the actor, reason and verified version without including state or secret material.

### Rehearse a cold restore

Run this check against a disposable deployment with synthetic data and its own state bucket. Local emulation cannot demonstrate native [R2 SSE-C through S3](https://developers.cloudflare.com/r2/examples/ssec/).

1. Commit two synthetic snapshots through the deployed API in one disposable workspace. Use Terraform 1.17.3 with a local `terraform_data` fixture and no external providers. Keep both original byte sequences, IDs and independently computed SHA-256 values in private scratch. Confirm both commit receipts and verify the audit head. For the 16 MiB snapshot, use 8 MiB of plain ASCII in `terraform_data.input`. Terraform records the input and computed value in resource state. Keep root outputs small. They share a separate 2 MiB and 150,000-token limit.
2. Fence writers. Start a clean recovery process with only the escrow copy, the proven head and read-only R2 credentials. Keep the Worker and database unavailable to this process. Use the account S3 endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` with region `auto`.
3. Using those credentials, confirm a GET of `state/<WORKSPACE_ID>/<VERSION_ID>/terraform.tfstate.pqkey.json` succeeds. Request one byte of the corresponding `terraform.tfstate` without customer key headers. Expect a key-related rejection. A network error, missing object or general access denial is inconclusive. Discard both responses without logging them.
4. Run the command above with the older version and its digest. Require failure and no output file. Repeat with the proven latest pair and require success. Run `cmp -s "$ORIGINAL_SNAPSHOT" "$PRIVATE_DIR/terraform.tfstate"` and require exit 0. Confirm mode 0600. A rerun to that path must fail and leave the bytes unchanged.
5. In a separate private directory, copy only the matching fixture configuration and recovered state. Use a local backend. Run `terraform init` then `terraform plan -refresh=false -detailed-exitcode`. Require exit 0. Keep output private. Record the candidate SHA, versions, byte counts, checks, durations and cleanup result. Revoke the temporary R2 credentials and clean up the disposable resources and local copies.

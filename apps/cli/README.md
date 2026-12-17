# Recover bootstrap state from R2

Use this command when the control plane is unavailable. It reads the production state bucket through the R2 S3 API and writes one protected local copy. It has no write path to R2. Local development uses a different storage format.

1. Fence all writers outside the unavailable service. Stop runners, block new dispatch, revoke outstanding credentials or wait out their validity, and verify there are no active writers. Keep this fence through repair. The `--writers-fenced` flag records your assertion in the command. It cannot impose or check the fence.
2. Identify the last confirmed version and its lowercase SHA-256 from independently retained commit receipts and audit history. Check pending checkpoints, interrupted applies and publication lag against the last confirmed head. If anything is uncertain, reconcile the outbox or inspect the exact pending candidate under the fence. Stop until you can prove the head. A bucket listing alone cannot prove that the newest receipts and their objects still exist.
3. Use a trusted host, a private directory on an encrypted volume, and the reviewed checkout with its frozen dependencies installed. Verify the escrowed seed against the recorded bootstrap key fingerprint. Supply the original 32-byte seed as canonical standard Base64 in a private regular file (0400 or 0600). Keep it outside the checkout. Never put it in a command argument, shell history, log or Terraform variable.
4. Provide read-only list and object access scoped to the state bucket through `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for temporary credentials, `AWS_SESSION_TOKEN`. Use an isolated shell with debug tracing off. Run from the checkout root and choose a new output path in the private directory.

```sh
node apps/cli/src/recovery.ts pull-state \
  --account-id "$ACCOUNT_ID" --bucket "$STATE_BUCKET_NAME" \
  --workspace-id "$WORKSPACE_ID" --version-id "$PROVEN_VERSION_ID" \
  --sha256 "$PROVEN_SHA256" --pq-seed-file "$PRIVATE_DIR/seed.b64" \
  --out "$PRIVATE_DIR/terraform.tfstate" --writers-fenced
```

The command requires a continuous authenticated marker chain ending at the specified version. It stops on an unresolved upload, including an incomplete marker. It checks the key envelopes, state bytes, digest, lineage and serial before creating the destination. A failed or interrupted recovery may leave a private temporary file. Inspect the private directory and retain or securely dispose of files according to your recovery procedure.

Preserve the verified copy and use a separate local backend for repair. Never point a writable backend at a historical object. Reconcile changes with actual infrastructure. Before cutover, compare lineage and serial to the current head. For a populated destination use a normal locked import or state push. Verify a zero-diff plan before restoring write access. Revoke emergency credentials and record the actor, reason and verified version without including state or secret material.

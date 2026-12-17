# Disposable Cloudflare environment

The orchestrator alone provisions and deploys here. Use the approved XMTP Labs profile, prefix `terroir-sbx-` and `terroir.supdoc.co`. This is a shared account. Never change organization-wide settings, touch another project, or point upstream tests at real state. Use synthetic data. The sandbox is sufficient for clean-install validation. No fresh account is required.

## Acquire and prepare

1. Hold one exclusive deployment lease in the sprint ledger. Check `cf auth whoami` for valid auth, expected account and expiry without logging tokens. Verify the active zone belongs to it. Check name collisions with the commands below. If a result exists, match it against the current lease and exact IDs before proceeding. Never adopt resources by prefix.
2. Use `--dry-run` before new operations. From a mode-0700 external run directory, capture only resource metadata. Record every success immediately so partial provisioning can be unwound. These commands are for a **fresh** namespace.

```sh
set -eu
umask 077
cf zones list --name supdoc.co
cf dns records list -z supdoc.co --name terroir.supdoc.co
cf workers scripts search --name terroir-sbx
cf d1 list --name terroir-sbx
cf r2 buckets list --name-contains terroir-sbx
cf zero-trust access applications list | jq '[.[] | .domain | select(. != null and contains("supdoc.co"))]'
# Stop here to review the results before creation.
```

```sh
cf d1 create --name terroir-sbx-org-db --read-replication-mode auto > db.json
for kind in state artifacts audit; do
  cf r2 buckets create --name "terroir-sbx-$kind" > "$kind.json"
done
export TERROIR_D1_ID="$(jq -er .uuid db.json)"
```

3. Use only `terroir-sbx-org-db`, `terroir-sbx-{state,artifacts,audit}`, sandbox-specific DO namespaces, Workflows, container, gateway, secrets and signing keys. Map the database **ID** in cf/config and bind R2 by exact name. Pass `--no-provision` after provisioning. Deny inherited production IDs, bindings, roles or remote dev credentials. The only public host is the control-plane custom domain. Disable workers.dev and previews, including for the route-free gateway.
4. Before exposing the app, create temporary Access apps on that hostname following [09](../architecture/09-implementation-contracts.md). Allow only the signed-in Cloudflare account email via an existing login method. No wildcard email, IdP changes or account-wide bypass. Verify unauthenticated UI denial, interactive login, unauthenticated API 401, signed URL rejection, executor denial and no redirects on discovery/ping. Real login may need the account holder. Keep any incomplete check explicit.
5. Build pinned inputs, check migration plan, dry-run the exact deployment, inspect every binding, then deploy privately first. Test a unique nonce through D1, an actor restart, native SSE-C put/get/delete and a Workflow. Record actual IDs and response checks. Only then run the selected feature checks. Drain before another rollout. Use sandbox-only test roles for cloud exchanges when supplied. Do not inspect existing AWS or GCP accounts.

## Return the lease

Close admission and cancel owned work safely. Export sanitized results. Remove owned bindings, triggers, custom domains and Workers before deleting the temporary Access apps. Check for residual DNS and routes. Delete only inventoried container apps, images, workflow data, fixtures, tokens, secrets and objects created by this lease. Never empty an unknown bucket. Use the recorded UUID for D1. Verify each target again before any destructive command. For instance, after confirming an exact match, preview `cf d1 delete "$TERROIR_D1_ID" --dry-run` then run it with `--force` instead of the preview flag. Use the corresponding `cf workers delete <name>` and `cf r2 buckets delete <name>` commands. Never force-delete a referenced Worker.

Repeat the collision queries and compare against the starting inventory. A zero exit is insufficient evidence. Check container, secret, workflow and Access inventories too. Remove temporary local secret files. Release ownership only after recording any residue and its cleanup path.

## Preparation rehearsal

On 2026-12-16 a disposable Worker used cf 1.1.0, Vite 8.4.4, @cloudflare/vite-plugin 2.1.1, Node 24.22.1 and pnpm 10.33.4. A name-only D1 binding failed with provisioning disabled. Supplying its UUID fixed it. HTTPS on the custom domain returned 404 for bad auth and 200 for a random private probe credential. A primary D1 query and fresh SSE-C round trips through all three buckets passed. Native ML-KEM-768 key generation and SHA3-256 digest were available. A direct SHAKE256 digest call failed. This did not test the complete X-Wing path. The probe, managed DNS, D1 and three buckets were deleted and verified absent. Two concurrent local checkouts also passed on separate ports with separate inspector ports. No probe code or secrets are retained as tests.

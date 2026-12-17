---
title: Upgrade Terroir
description: Check the existing installation, pause new work, drain writers and verify the rollout before reopening the queue.
---

Use a trusted Terroir release checkout and the operator root from [bootstrap migration](/start/migrate/). Terraform updates infrastructure. The release command deploys code and activates Worker settings. Check [compatibility](/reference/compatibility/) and [backups](/operations/backup/) before scheduling downtime.

## 1. Check the original installation

Use the same toolchain as [installation](/start/install/), plus `curl` and `jq`. Start in the release checkout. Substitute the original root and hostname.

```sh
pnpm install --frozen-lockfile
umask 077
platform="$HOME/platform-infra"
bootstrap="$PWD/tools/bootstrap/index.ts"
host="tf.example.org"
unset TF_CLI_CONFIG_FILE TF_WORKSPACE TF_DATA_DIR
node "$bootstrap" status "$platform"
```

Require `managed` or `managed without backup`. Retain `migration.json` and at least one of `org.sha256` or `before.tfstate`. If both proofs survive, they must agree. For lost backend metadata, [restore the original operator root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#deploy-a-release-or-gateway-change). Stop on a migration prompt.

For earlier installations, resolve these issues before deploying.

- For roots created before `terraform_data.installation_identity`, compare the original inputs with receipts, deployed bindings and live Access policy. [Adopt the guard](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#choose-the-installation-identity) separately. Expect just the guard and a clean follow-up plan. Stop if a previously adopted guard is missing.
- If the runner still has `Account API Tokens Write`, [replace the infrastructure token](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#replace-an-infrastructure-token) with one that only reads token metadata before admitting further runs.
- Confirm migration `0011` is installed so maintenance is available. On builds before timestamped receipts, finish or discard outstanding plans and empty the queue. Before migration `0013`, [check project names for case collisions](https://github.com/neekolas/terroir/blob/main/apps/control-plane/MAINTENANCE.md#prerelease-project-names) and resolve them while preserving project IDs.

## 2. Pause new work as the owner

Refresh the isolated organization owner login. Automation credentials cannot change maintenance mode. The shell function below pipes its authorization header directly to curl. Use the exact installation hostname and keep shell tracing off.

```sh
HOME="$platform.private" terraform login "$host"
```

```sh
terroir_maintenance() {
  jq -er --arg host "$host" \
    '.credentials[$host].token | select(startswith("tfc_u_")) | "Authorization: Bearer \(.)"' \
    "$platform.private/.terraform.d/credentials.tfrc.json" |
    curl --disable --silent --show-error --fail --header @- "$@" \
      "https://$host/api/v1/admin/maintenance"
}
terroir_maintenance --request PUT --header 'Content-Type: application/json' \
  --data '{"enabled":true}'
```

Record `revision`. Repeat the following request until every page is clear. Each poll checks up to 200 workspaces. A blocked page repeats.

```sh
terroir_maintenance
```

Proceed only with the same revision, `enabled: true`, `ready: true`, `partial: false` and empty `blockers`. Stop on a timeout, error or revision change.

Maintenance survives restarts. It blocks new dispatches, locks, rollbacks and staged adoptions. Existing writers can checkpoint and unlock. Never force-unlock a live writer. Verify uncertain stops and use [run recovery](/operations/recovery/) before retrying an interrupted apply.

## 3. Deploy with a separate release token

Supply `CLOUDFLARE_API_TOKEN` from the release secret manager. The [independent release root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/release/main.tf) can provision this token locally using the original account ID and prefix. Keep its state and credentials outside Terroir runners.

```sh
node "$bootstrap" release "$platform"
```

The installer checks the migration receipt, original version, current cloud lineage, published markers and stable maintenance revision. It builds the UI, applies D1 migrations and rolls out the control plane and runner image. It preserves Worker secrets.

### Only for a gateway change

Keep maintenance enabled. Review the manifest against the intended [cloud grants](/runs/credentials/).

```sh
HOME="$platform.private" terraform -chdir="$platform" output -json gateway_manifest
```

Revoke existing grants before deploying the gateway. Compare the reported SHA-256 with the independently calculated digest.

```sh
node "$bootstrap" gateway "$platform"
node apps/oidc-gateway/digest.ts "$platform.private/gateway.json"
```

An owner must verify a live exchange before enabling each grant.

## 4. Verify and reopen

```sh
node "$bootstrap" probe "$platform"
terroir_maintenance
```

Check the same drained revision, deployed Worker versions, rollout status, bindings, Access sign-in and runner image. If any result is uncertain, **leave maintenance enabled**. Inspect migration history and active versions before retrying.

Once verified, reopen admission and confirm `enabled: false`.

```sh
terroir_maintenance --request PUT --header 'Content-Type: application/json' \
  --data '{"enabled":false}'
unset CLOUDFLARE_API_TOKEN
```

Revoke the isolated owner login in Terroir. Replan any discarded work and confirm a trusted zero-change run completes.

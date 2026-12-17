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

Require `managed` or `managed without backup`. Retain `migration.json` and `org.sha256`. The installer checks both. If you keep `before.tfstate`, its digest must agree too. For lost backend metadata, [restore the original operator root](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/README.md#deploy-a-release-or-gateway-change). Stop on a migration prompt.

## 2. Pause new work as the owner

[Sign in as the owner](/operations/recovery/#sign-in-as-the-owner) once for this upgrade. Return here in the same shell before running the remote check. Automation credentials cannot change maintenance mode. Pause other writers independently through verification.

The shell function below pipes its authorization header directly to curl. Use the exact installation hostname and keep shell tracing off.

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

Keep the isolated owner login for the [zero-change remote check](/operations/recovery/#check-the-remote-run). Revoke that login when finished. Resume other writers and replan discarded work only after the check passes.

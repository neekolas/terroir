# Drain before deployment

Use a human organization owner's bearer token over HTTPS. The browser session alias is `/api/internal/admin/maintenance`. Bootstrap and automation credentials cannot change the gate.

1. Send `PUT /api/v1/admin/maintenance` with JSON `{"enabled":true}`. Record the returned `revision`.
2. Poll `GET /api/v1/admin/maintenance`. Each poll checks up to 200 workspaces. A clear partial page advances the scan automatically. A blocked page repeats until its writers finish. Each entry in `blockers` identifies a workspace and the first reason it still blocks deployment.
3. Deploy only when `enabled` and `ready` are true, `partial` is false, `blockers` is empty and the revision matches. On an error, timeout, or revision change, stop and recheck the gate. Coordinate with other owners so nobody reopens admission during deployment.
4. Keep the gate enabled through verification. Send `PUT /api/v1/admin/maintenance` with `{"enabled":false}` to resume. Confirm the response has `enabled:false`.

The gate persists across restarts. It blocks new dispatches, state locks, rollbacks and staged adoptions. Existing writers can checkpoint and unlock. Cancellation and stop verification remain available. An unverified stop blocks deployment. A stopped, uncertain apply still requires explicit recovery before that workspace can run again. Never force-unlock a live writer to clear a blocker.

## CLI upgrades

Use `terroir upgrade` for an installed release. It owns the maintenance gate until it finishes. The manual toggle cannot interfere. One human organization owner controls the operation. Reauthenticate as the same owner before resuming. The UI serves a maintenance page while the API accepts recovery, deployment checks and the single pinned bootstrap run.

`GET /api/v1/admin/upgrade` returns the running version, active upgrade and last completion. `POST` to the same endpoint with an `action`. Every action after `begin` requires the exact active `id` and `revision`.

| Action      | Required phase | Effect                                                                                                                                       |
| ----------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `begin`     | Online         | Pin the bootstrap `workspaceId`, target `release` and `releaseDigest`. Start draining.                                                       |
| `cancel`    | Draining       | Reopen before the core rollout begins.                                                                                                       |
| `drained`   | Draining       | Require a clear maintenance scan, free bootstrap queue and finalized state. Enter core rollout.                                              |
| `configure` | Core           | Check the running release and pin the archive SHA-256 as `configDigest`.                                                                     |
| `retry`     | Configuring    | After an expired upload or stopped unsuccessful run, require a free workspace and a fresh explicit `configDigest`. Rotate the upgrade ID.    |
| `verify`    | Configuring    | Require owner-approved success and finalized state. Derive `gatewayDigest` from the committed manifest.                                      |
| `finish`    | Verifying      | Check the reported `gatewayDigest`, live gateway version and digest, grant revisions and workspace settlement. Record completion and reopen. |

During configuration the owner sends `X-Terroir-Upgrade` with the upgrade ID on configuration creation, run creation and approval. The server binds one configuration and one run. Checkpoints continue through the ordinary backend. Only that run may use bootstrap management permissions once drained. During verification revoke stale grants. A new grant starts disabled and requires its own live exchange before activation.

After interruption inspect the active phase and run before resuming. If a writer may have mutated infrastructure, verify its stop and reconcile the actual resources against the last checkpoint before retrying. A failed core deployment needs repair with the operator CLI while the service is unavailable. Never edit the gate row or use force-unlock to skip recovery.

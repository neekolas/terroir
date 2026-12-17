# Drain before deployment

Apply migration 0011 before using the gate. Use a human organization owner's bearer token over HTTPS. The browser session alias is `/api/internal/admin/maintenance`. Bootstrap and automation credentials cannot change the gate.

1. Send `PUT /api/v1/admin/maintenance` with JSON `{"enabled":true}`. Record the returned `revision`.
2. Poll `GET /api/v1/admin/maintenance`. Each poll checks up to 200 workspaces. A clear partial page advances the scan automatically. A blocked page repeats until its writers finish. Each entry in `blockers` identifies a workspace and the first reason it still blocks deployment.
3. Deploy only when `enabled` and `ready` are true, `partial` is false, `blockers` is empty and the revision matches. On an error, timeout, or revision change, stop and recheck the gate. Coordinate with other owners so nobody reopens admission during deployment.
4. Keep the gate enabled through verification. Send `PUT /api/v1/admin/maintenance` with `{"enabled":false}` to resume. Confirm the response has `enabled:false`.

The gate persists across restarts. It blocks new dispatches, state locks, rollbacks and staged adoptions. Existing writers can checkpoint and unlock. Cancellation and stop verification remain available. An unverified stop blocks deployment. A stopped, uncertain apply still requires explicit recovery before that workspace can run again. Never force-unlock a live writer to clear a blocker.

Before migrating a development build that predates timestamped receipt IDs, finish or discard all outstanding plans and empty the queue. Those prerelease receipts cannot safely be admitted for the first time under the new replay guard. Replan after upgrading. Never edit a receipt or clear an interruption in storage.

## Prerelease project names

Migration [0013](migrations/0013_project_names.sql) makes project names unique regardless of ASCII letter case. Before upgrading a prerelease database, check for collisions in its D1 console.

```sql
SELECT id, name
FROM projects
WHERE name COLLATE NOCASE IN (
  SELECT name FROM projects GROUP BY name COLLATE NOCASE HAVING count(*) > 1
)
ORDER BY name COLLATE NOCASE, id;
```

An empty result is ready for migration. For each collision, choose distinct names with the project owners. Rename through the existing Terraform resource, UI or API before the release. Preserve each project ID. If a Terraform map key changes, move the resource addresses and check that the plan has no replacements. Update exact project names in CLI configuration and identity grants. Recheck the query before deploying.

The index rejects unresolved collisions. It never renames, merges or deletes projects. If a concurrent rename blocks migration, keep the deployment stopped and inspect migration history before retrying. Do not edit directory rows directly.

# 02 — Actor state, storage and cryptography

**WorkspaceDO decides which state is current.** An R2 object can be a partial upload, a refused checkpoint or a historical version. Proving the latest head offline requires the commit chain and an independently retained receipt.

[Chapter 09](09-implementation-contracts.md) defines the rules to preserve. [Chapter 10](10-state-machines.md) maps the guarded transitions. This chapter locates the durable records, describes what can be reconstructed after an outage and identifies which credentials can read them.

## 1. Actor topology

A single installation serves one organization. D1 owns the directory and shared policy. Each SQLite Durable Object owns the decisions that must serialize for one entity. R2 holds the bytes and immutable history. The Worker checks identity, authorization and parent relationships before selecting an actor. Knowing a name confers no authority.

### 1.1 Actor addressing, pinning & concurrency rules

Use the [registered bindings](../../tools/bootstrap/deploy-config.ts) and their `getByName` adapters. IDs survive renames. A workspace move preserves the state path and changes the applicable project grants.

| Actor and binding | Name | Durable responsibility |
| --- | --- | --- |
| [ProjectDO](../../apps/control-plane/src/directory/store.ts) · `PROJECTS` | `project:<projectId>` | Mirror the directory revision and explicit settings. Resolve inherited defaults and permissions on read. |
| [WorkspaceDO](../../apps/control-plane/src/state/actor.ts) · `WORKSPACES` | `workspace:<workspaceId>` | Own admission, locks, state head, recovery, publication, workspace variables, configuration pointers and current index pages. |
| [RunDO](../../apps/control-plane/src/runs/actor.ts) · `RUNS` | `run:<runId>` | Own one run, its pinned inputs, approvals, phase receipts, stop evidence, log index and pending notifications. |
| [VariableSetDO](../../apps/control-plane/src/variables.ts) · `VARIABLE_SETS` | `varset:<setId>` | Own versioned variable values. Retiring a set leaves a tombstone. D1 owns its name and attachments. |
| [RunnerDO](../../apps/control-plane/src/runner.ts) · `RUNNERS` | `runner:<phase>:<runId>` | Own the execution attempt, container, dispatch record and bounded recovery channel for one plan or apply. |
| [OrgHubDO](../../apps/control-plane/src/events.ts) · `ORG_HUB` | `org-hub:primary` | Track a change sequence and hibernatable sockets of browsers and agents. |
| [AuditSinkDO](../../apps/control-plane/src/events.ts) · `AUDIT` | `audit-sink:shard-0` | Own mutation intents, pending events, the sealed batch and archive cursor. Keep seven days of tool calls and run events for [agents](13-agents.md). |
| [AgentWebhooksDO](../../apps/control-plane/src/webhooks/actor.ts) · `AGENT_WEBHOOKS` | `agent-webhooks:primary` | Own the [webhooks of agents](13-agents.md#5-webhooks), their place in the run events and the retries. |

[Workspace and run adapters](../../apps/control-plane/src/platform.ts) use stable IDs. State version and configuration IDs encode their workspace. Resolve the parent and check both access and the stored identity. GitHub Actions exchanges proof against workspace or project policy, so there is no repository actor.

## 2. RPC and transaction boundaries

* [Records](../../apps/control-plane/src/records.ts) provides versioned reads and compare-and-set. An absent key reads as version zero. A successful write increments the version even when the new value is null. A delayed request cannot recreate a deleted value using its old version.
* [Directory writes](../../apps/control-plane/src/directory/store.ts) reserve names and advance revisions in D1. A single-resource read retries publication of the latest settings to the actor. An older revision cannot overwrite a newer one. Deletion reserves a token, fences the workspace, then removes the row. Retry the same deletion method after a lost response. Deletion leaves historical state intact.
* External calls can interleave. Persist intent before crossing a boundary. On return, reread the receipt, revision, generation or head that authorized the change. Complete local SQL and synchronous key-value updates in one transaction. D1, an actor and R2 have separate commit points.
* [Admission](../../apps/control-plane/src/state/admission.ts) briefly uses `blockConcurrencyWhile` for the primary deployment-gate lookup and local decision. A failed lookup blocks new work. Existing writers can checkpoint and release during a [deployment drain](../../apps/control-plane/MAINTENANCE.md).
* A Workflow carries phase references. RunnerDO persists dispatch before the execute request. Recover a lost response by inspecting the same receipt. Only verified termination settles a stop. The [attempt reducer](../../packages/runner-port/src/attempt.ts) and [run reducer](../../packages/domain/src/run.ts) preserve separate execution and approval decisions.

## 3. D1 for the shared directory

Project and workspace names, membership, grants, policy revisions and deployment state require indexed joins, unique constraints and conditional writes across entities. A singleton organization actor could serialize those mutations but would route unrelated lookups through one actor. D1 provides these constraints in SQL. The trade-off is a primary round trip for fresh decisions and explicit repair when an actor update fails after a directory write.

The installer selects automatic read replication. [Request middleware](../../apps/control-plane/src/index.ts) starts `withSession("first-primary")`. The first query reaches the primary. Later queries have sequential consistency within that session. A [D1 bookmark](https://developers.cloudflare.com/d1/best-practices/read-replication/) supplies a lower bound on a read. Another principal can revoke access after that point.

Use a fresh primary lookup for current [credentials](../../apps/control-plane/src/identity/credentials.ts) and [grants](../../apps/control-plane/src/identity/authorization.ts). Check live actor authority too. The [GitHub exchange](../../apps/control-plane/src/identity/trust.ts) can return `X-Terroir-D1-Bookmark`. There is no general bookmark cookie or socket-to-D1 propagation.

OrgHubDO sends a sequence and an invalidation. On connection or a gap, reread the authorized HTTP views. An unavailable notification cannot roll back a committed write. Agents only get a signal that [run events](13-agents.md#4-events) may exist. [Log sockets](../../apps/control-plane/src/runs/log-socket.ts) have separate authorization, byte offsets and acknowledgements. Revoked access closes a socket with `4003`.

## 4. Schema and metadata ownership

### 4.1 Bounded D1 schema

The [initial D1 schema](../../apps/control-plane/migrations/0001_initial.sql) creates the complete directory and its guards on first install. The installer and [SQLite test fixtures](../../tests/d1.ts) apply the same files in order.

| Area | Records and guards |
| --- | --- |
| Organization and workspaces | Organization defaults, project and workspace names, revisions, deletion tokens and output consumers. |
| Identity and authorization | Users, roles, teams, memberships, grants, trust rules, replay IDs, API token hashes, login codes and bootstrap revocations. |
| Variable sets | Metadata, attachments and workspace move guards. |
| Schedules and run triggers | Schedule cursors, the policy and revision of each pending claim, drift evidence, trigger edges and outstanding deliveries. Acknowledgement removes a delivery. |
| Cloud grants | Gateway grant epoch and manifest digest. A project move deletes the workspace grants. |
| Deployment gate | Maintenance state and scan revision. |

Look up `api_tokens` by ID, compare `kind` and the SHA-256 `hash` of the entire bearer, check expiry and resolve the current subject. A token is returned once. `last_used` updates when missing or over five minutes old. It is approximate. Executor token hashes live with phase receipts. D1 has no per-run archive, keyring or audit segment manifest.

### 4.2 Actor records and cold pages

The actor constructors define the SQLite tables. [Admission](../../apps/control-plane/src/state/admission.ts) uses SQL triggers to constrain the queue. [State requests](../../apps/control-plane/src/state/actor.ts) deduplicate declarations within a manual lock. [LogStore](../../apps/control-plane/src/runs/log.ts) maps phase, sequence and byte offset to encrypted chunks. [AuditSinkDO](../../apps/control-plane/src/events.ts) uses `intents`, `denials`, `pending`, `agent_calls` and `run_events`. Small records, counters, receipts and work awaiting publication also use the actor's SQLite-backed key-value storage.

[Run and configuration indexes](../../apps/control-plane/src/runs/references.ts) keep up to 200 IDs per current page. A full committed page is archived under `history/<workspace>/<collection>/through-<last ordinal>` before a writer starts the next page. Concurrent writers archive the same bytes. A run records its proposed position before the conditional write. If the response is lost, a retry checks the occupant of that position, even after rollover. Readers capture the current total once. For position `p`, counting from one, the containing archive ends at `ceil(p / 200) × 200`. A direct workspace page can skip every intervening archive. A missing required page stops the request. The run actor owns status independently of the index.

A [configuration version](../../apps/control-plane/src/runs/configuration-store.ts) can precede every run. The archive key is `config/<workspace>/<cv>.tar.gz`. Append `.pending.json` for the reservation and `.uploaded.json` for the completed manifest. WorkspaceDO accepts the digest under compare-and-set and retains up to 16 unfinished publications. A duplicate upload with matching bytes or a sweep can finish publication. Recheck the requester before automatic dispatch and reuse the deterministic run ID. The workspace assigns a creation order before the first object write. An interrupted reservation leaves a gap and counts as prior activity for destroy safety. The current relationship, eligible public input and last applied version change on [separate transitions](10-state-machines.md#configuration-directory-and-automation). The workspace reads those references from bounded local storage.

## 5. Workspace state and recovery

### 5.1 Container state path

The [stock client contract](12-terraform-client-contract.md) governs the wire behavior. The [runner override](../../containers/tf-runner/src/phase.ts) selects Terraform's HTTP backend. `TF_HTTP_USERNAME=run` and the phase credential in `TF_HTTP_PASSWORD` supply Basic authentication over TLS. The [backend](../../apps/control-plane/src/state/backend.ts) verifies the run, workspace, receipt, phase and token hash. Plans read the pinned version. Applies read the current head and can take a subordinate backend lock. The container receives plaintext state as needed and has no R2 credentials or object keys.

### 5.2 Write authority

The FIFO queue grants the next eligible writer. Speculative plans have read authority only and wait when 25 of them hold a turn. An apply-capable plan can transfer its position to a distinct apply receipt. A saved plan releases its place and must rejoin. See [admission and recovery](10-state-machines.md#admission-and-recovery).

A manual lock binds a principal and a fresh generation. The browser sends the lock ID the operator reviewed. Stock Terraform omits it, so the server pins the generation at request start. Unlock clears the declaration index. An authorized force-unlock can fence an in-flight upload. It cannot clear an active run, an unpublished head or an uncertain apply.

### 5.3 State publication

Follow the [transition diagram](10-state-machines.md#state-writes-and-archive-publication), [ticket types and guards](../../apps/control-plane/src/state/snapshot.ts), [upload handler](../../apps/control-plane/src/state/uploads.ts) and [actor transaction](../../apps/control-plane/src/state/actor.ts). Paths below are relative to `state/<workspace>/` in `STATE_BUCKET`.

1. **Reserve.** Arm recovery before exposing a ticket. Bind its unique version ID to the actor, lock generation, expected head, declaration, deadline and any apply receipt. Manual reservations remain exclusive until they finish or expire. A backend checkpoint also pins the Terraform lock ID and observed head.
2. **Receive.** [Stream](../../apps/control-plane/src/state/stream.ts) through a [bounded JSON scan](../../apps/control-plane/src/state/scan.ts) while computing SHA-256 and Terraform's MD5. Check version 4, a nonnegative safe serial, lineage and outputs. A writing ticket fixes the byte digest. Save `<version>/terraform.tfstate` and, when needed, `outputs.json`. Optional `show.json` can arrive independently. Its absence or failure cannot roll back the raw commit.
3. **Decide.** Recheck authority after upload. In one local transaction check the live holder, generation, receipt, recovery fence, deadline, expected head and declared fields. Serial zero is valid initially. Later writes must keep lineage and increase serial. A separately authorized and audited force push can change lineage or rewind serial. All other guards still apply.
4. **Commit or refuse.** Replace the ticket with an outbox entry. Success advances the head and sequence and sets `state:publishing`. A refusal advances a separate counter and leaves the head unchanged. No external operation runs inside this transaction.
5. **Publish.** Write `<version>/metadata.json` and `history/<sequence>.json` or `refused/<sequence>.json`. For successful executor writes also write `receipts/<receipt>/<sha256>.json`. Only a committed version gets `<version>/commit.json` with its predecessor, sequence and content identity. Record a stable audit event. Clear the corresponding outbox entry and matching publication fence only after acknowledgement.

A head can be visible with `marker-pending` while publication is incomplete. Later writers stay blocked. Looking up that version retries publication. Replays must agree on the bytes. A delayed retry for an earlier checkpoint of the same apply can return its archived receipt without moving the head backwards.

**Progress after a stalled checkpoint.** An apply can continue after a storage error. The actor accepts a higher serial from the same live receipt only after validating the complete new payload against the same lock generation, expected head and lineage. In a single transaction it moves the earlier ticket to recovery only and records the new writing ticket. A stale completion or replay of the earlier bytes cannot win. Keep the old digest fenced for the rest of the receipt. When the old bytes are present, preserve them as staged evidence. If they remain absent through the 15-minute grace period, publish an abort record. Neither outcome changes the new head. This exception never applies to an unverified declaration or a manual upload.

### 5.4 Failure boundaries and deadlines

| Interruption | Durable outcome and repair |
| --- | --- |
| Process exits during upload | A ticket expires after 15 minutes. An expired writing ticket with matching authenticated bytes can only become refused evidence. After a further 15 minutes without a body, remove write eligibility and queue an authenticated `abort.json` atomically. A late PUT cannot commit. Unused reservations can be dropped after the grace period. |
| R2 or audit fails after commit | The alarm retries the current publication first. It schedules another wake before I/O, then rotates through up to eight entries per task type for tickets, outbox records, aborts, optional-view failures and scratch cleanup. An older failure cannot permanently occupy the front of a page. |
| Client disappears during a large upload | Full 2 MiB blocks spill under a private encrypted scratch prefix. New spill writes stop after 15 minutes. Normal completion removes that prefix. After 30 minutes the actor can reap it independently of the current size limit. |
| Terraform stops after a provider change | There may be no checkpoint. An uncertain apply advances the recovery generation, invalidates prior plans and blocks writes even if the head is unchanged. Preserve the last head, receipt and any staged evidence. |

The default request limit is 95 MiB. Set `MAX_BODY_BYTES` only within the verified zone limit. Inline creation also caps the JSON body at 12 MiB and each decoded file at 8 MiB. The output projection has separate limits of 2 MiB and 150,000 tokens. Use signed upload URLs for larger state. Their deadline cannot extend a live reservation.

State writes, rollback and offline recovery accept at most 128 nested JSON containers and 24,576 UTF-16 code units per decoded object key or numeric literal. Enforce the limit on partial and complete tokens. Provider string values stream separately.

The [JSON reader](../../apps/control-plane/src/json-reader.ts) counts decoded string data in pieces of up to 256 UTF-16 code units, keeping surrogate pairs together. It restarts the count at each string. Changing a serial or splitting an upload at a different byte must leave the output budget unchanged. [Rollback](../../tests/state/check.ts) checks that only the serial bytes change when a near-limit state is restored.

### 5.5 Inspection, adoption and rollback

[State routes](../../apps/control-plane/src/state.ts) audit downloads and redirect with `307` to a same-origin [signed URL](../../apps/control-plane/src/signed.ts) valid for 60 seconds. The encrypted grant binds the principal, origin, method, path and deadline. The serving request revalidates the principal and checks permission again. Treat the URL as a credential. [Output lists](../../apps/control-plane/src/state/resources.ts) mask sensitive values. Approved consumers can fetch individual current sensitive outputs with audit. A CI token cannot fetch sensitive details. Reading historical outputs requires raw state permission.

An authenticated runner can preserve a failed checkpoint or `errored.tfstate` for an administrator. Malformed data may retain only a verified size and digests. Diagnostic-only files, empty lineage and oversized projections cannot be adopted. Transport failures and request-size rejection may leave no usable evidence.

Verify termination and account for issued credentials before resolving an interruption. Require an owner for bootstrap and a workspace admin or owner otherwise. The operator can adopt a matching usable checkpoint, reconcile without moving the head, or explicitly accept the warning and request a fresh manual plan. Bind the decision to the interrupted receipt and reviewed head. A retry has a new run ID and cannot resume the old apply.

Adoption and rollback require a reason, an expected head and an exclusive maintenance lock. Check lineage, preserve the source and rewrite only the root serial to `max(head.maxSerial, source.serial) + 1`. Publish a new version through the same write path.

## 6. Key custody and authenticated storage

### 6.1 Trust boundary

For permanent installs, the [vault adapter](../../apps/docs/src/content/docs/reference/setup.md) escrows a 32-byte X-Wing private seed in canonical standard Base64. The deployed control plane reads `PQ_KEK_PRIV_V1` from Secrets Store. Retain a separately verified independent copy and its fingerprint outside Terraform state. Keep the transfer signing secret separate.

Anyone who can replace the bound Worker can arrange to read state. A holder of the seed and bucket access can decrypt objects. The seed can also authenticate new envelopes. Restrict escrow access to trusted recovery operators. A bucket reader alone can see names, sizes, digests and wrapped keys. A bucket administrator can delete data or restore an older set of objects. Independent proof of the latest head is essential.

A bootstrap plan has read-only Terroir management authority. Legacy Terraform state can still contain a Cloudflare infrastructure write token. Trust merged bootstrap code at that level. The default disables speculative plans and requires owner approval for apply. Keep release credentials outside the runner.

### 6.2 Envelope format

Use the same [crypto implementation](../../packages/crypto/src/index.ts) online and offline. The [recovery tests](../../apps/cli/src/recovery.test.ts) include a published X-Wing draft-09 vector. The suite is `v=1`, `kem=X-Wing-MLKEM768-X25519`, `aead=A256GCM`, `pqKekId=v1`.

* Generate a fresh random 32-byte data key. Encapsulate with `@noble/post-quantum` using the public key derived from the seed. Web Crypto AES-256-GCM wraps the data key with the shared secret.
* The binding is a JSON string. For objects it encodes `["object", mode, bucket, key, size, sha256]`. For secrets it encodes `["secret", context]`. Wrap additional authenticated data is the UTF-8 JSON encoding of `["terroir:pq-wrap", suite, binding, kemCtB64]`.
* Derive a separate 32-byte writer key with HKDF-SHA-256 from the seed and info `terroir:writer:v1`. HMAC-SHA-256 authenticates the JSON encoding of `[suite, binding, kemCtB64, wrapIvB64, wrappedKeyB64]`. Anyone with a public key can encapsulate. The writer MAC protects against forged envelopes. Check the suite and MAC before decapsulation.
* The wrapped record contains the suite fields and canonical Base64 fields `kemCtB64`, `wrapIvB64`, `wrappedKeyB64` and `macB64`. Their decoded sizes are 1,120, 12, 48 and 32 bytes respectively. Preserve field order when encoding authenticated tuples and the suite object.

For [sensitive variables](../../apps/control-plane/src/variables/values.ts), bind the parent and variable ID with `var:<workspace>:<variable>` or `varset-var:<set>:<variable>`. [Run overrides](../../apps/control-plane/src/runs/admission.ts) bind the run ID. Encrypt the payload under the data key with a separate random IV and the binding as additional authenticated data. Persist `{wrapped, iv, ciphertext}`. A metadata-only edit preserves a sensitive value. Ordinary variable values can be plaintext.

### 6.3 R2 object protocol

[Artifact storage](../../apps/control-plane/src/artifacts.ts) uses native [R2 SSE-C](https://developers.cloudflare.com/r2/examples/ssec/) for deployed payloads. Each raw file, projection, archive index, log chunk, commit marker and audit segment has its own key. State uses the physical `STATE_BUCKET_NAME` in the binding. The other two buckets use the literal binding names `ARTIFACTS_BUCKET` and `AUDIT_BUCKET`.

1. Create `<key>.pqkey.json` conditionally with `etagDoesNotMatch: "*"`. This readable sidecar contains `mode`, `bucket`, `key`, `size`, lowercase `sha256` and `wrapped`. It must be durable before the encrypted payload. A retry authenticates the winning sidecar and reuses its key only for the exact same content.
2. Create the body conditionally with `ssecKey` and a SHA-256 checksum. Check the returned size and key MD5. MD5 serves protocol compatibility and key identification. SHA-256 binds content to the authenticated envelope.
3. Read using the expected object identity. Verify length and digest. For native streamed reads compare R2's stored SHA-256 against the authenticated sidecar before releasing the stream. Fail closed on an unexpected envelope, a body without a sidecar or conflicting content.

Local loopback emulation uses the separate `local-aes-gcm` mode. Large local objects use encrypted blocks and a manifest. Local success cannot establish native SSE-C or S3 interoperability. Use the [cold restore rehearsal](../../apps/cli/README.md#rehearse-a-cold-restore) for that check.

### 6.4 Key lifetime

There is one supported seed generation. Key rotation is not supported. It is planned for a later release. Replacing the secret in place would prevent the service from authenticating prior envelopes or reading their contents. Retain all sidecars and escrow for as long as any dependent data must remain recoverable.

### 6.5 Offline recovery

Follow the [operator runbook](../../apps/cli/README.md) and use the [read-only CLI](../../apps/cli/src/recovery.ts) when the control plane is unavailable.

1. Fence writers independently. Verify runner termination and outstanding credentials. `--writers-fenced` records the operator's assertion. The CLI cannot enforce it.
2. Supply the independently proven version ID and SHA-256, the verified seed in a private file and bucket-scoped read-only R2 S3 credentials. The default size limit is 95 MiB plus 16 bytes for serial growth. For larger states, pass the trusted limit used when writing that version as `--max-body-bytes`.
3. Inventory the workspace across listing pages. Every committed version must belong to a continuous predecessor chain ending at the proven head. Match checkpoint receipts to their markers. Other candidates require authenticated refusal or abort evidence. Stop on an unexplained upload, missing marker, gap or conflicting receipt. Never manufacture a marker or choose the largest serial.
4. Stream the head into a private temporary file. Verify length, SHA-256, MD5, state format, lineage and serial before linking it to a new `0600` path. This verifies the selected payload. A full historical integrity check and restoration of the databases are separate operations.
5. Keep the verified copy intact. Repair on a separate local backend. Compare the repaired state with the live destination under a fence. Use a normal locked import or push for a populated destination. Verify a zero-diff plan before reopening writes. Revoke emergency credentials and record the recovery without secrets.

## 7. Retention and audit

### 7.1 Expiry, cleanup and evidence

Check a deadline when exercising authority. Physical cleanup can happen later. [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) can be retried, so durable work must be safe to repeat. A timer alone cannot prove that a writer stopped.

| Record | Lifetime and cleanup |
| --- | --- |
| Login codes and tokens | [PKCE codes](../../apps/control-plane/src/identity/oauth.ts) last 60 seconds and are single use. CLI login issues a 90-day user token. A later authorization removes expired codes. Token expiry or revocation invalidates access independently of row cleanup. |
| CI and management tokens | [CI policy](../../packages/oidc/src/index.ts) caps issuance at 900 seconds. Keep a consumed GitHub JTI hash through the upstream expiry plus 60 seconds. Exchange removes expired replay rows and expired CI and management tokens. Bootstrap management requires the live phase. RunDO revokes its token on settlement. A timeout plus five minutes bounds its lifetime. |
| Admission and approvals | Observation renews a waiting claim for 24 hours. Approval defaults to seven days and is configurable from one to 30. Unused grants can expire. A dispatched attempt requires settlement. Reject first delivery at 65 days. Retain closed receipts for 66 days before lazy cleanup. |
| Configuration versions | Reservation expires 15 minutes after creation. Automatic dispatch expires separately 15 minutes after upload acceptance. Repair the published manifest even after dispatch expires. The run retention timer leaves configuration archives and indexes intact. |
| Run logs and plan artifacts | [RunDO](../../apps/control-plane/src/runs/actor.ts) measures `RUN_RETENTION_DAYS` from the terminal timestamp, default 30 days. At expiry, after publishing the terminal result, mark the run expired. List the exact run’s log prefix in batches of 500. Remove data, sidecars and interrupted appends, even when no index row was written. Drain the SQL index in bounded batches. Delete the plan, JSON plan and provider lock for the plan receipt. Remove their sidecars too. Keep run metadata, active references and recovery evidence, including interrupted runs with an authorized retry. |
| State and audit | Retain indefinitely, including version indexes, staged evidence, aborts, markers, receipts and sidecars. Never apply a blanket age rule to a bucket. |

### 7.2 Audit publication

The [request middleware](../../apps/control-plane/src/index.ts) records a durable intent before an authenticated API mutation. Run actions use RunDO's own outbox. [AuditSinkDO](../../apps/control-plane/src/events.ts) moves the intent to pending with the HTTP outcome in one transaction. An intent still open after five minutes becomes `unknown`. A lost acknowledgement cannot safely be classified as failure. Use the underlying resource and its receipt to determine the result.

Producers replay stable event IDs for state publication and run decisions. The sink checks pending IDs and archived receipts. It schedules the first flush after five seconds. Before external I/O it seals a batch of up to 100 events by sequence number and arms a 60-second retry. New events cannot change the bytes in a sealed batch. Write the encrypted JSON array to `audit/v1/<16-digit-segment>.json` and stable-ID receipts to `audit/receipts/v1/<sha256-of-event-id>`. Only then advance the archive cursor and delete that batch in one transaction. An R2 outage leaves the sealed work available for retry.

The creation, the plan that waits for approval and the end of a run also add a row to `run_events` in that transaction. Its number in the audit log is the cursor of the [agents that follow runs](13-agents.md#4-events).

`GET /api/internal/audit` requires `audit:read`. A page spans pending events and up to five archived segments, returning at most 50 events. Keep tokens, request bodies, signed URLs and state out of audit details and free-text reasons.

When changing this area, use the [property and fault models](../testing.md#property-and-fault-models) and [state integration histories](../../tests/state/check.ts). Only a deployed rehearsal can verify native encryption and recovery across the Workers and S3 APIs.

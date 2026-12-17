# Statesman

## Overview & Metadata

| Field | Value |
|---|---|
| **Repository** | `https://github.com/Ripwords/statesman` (inspected at commit `01b560f`, 2026-10-13) |
| **License** | MIT (`package.json`, `README.md`) |
| **Language & Stack** | TypeScript end-to-end; Nuxt 4 (`4.6.0`) + Nitro / h3 (`1.15.11`) + Nuxt UI (`4.11.0`); Drizzle ORM (`0.45.2`) over PostgreSQL (`pg` for Node / `@neondatabase/serverless` HTTP for serverless); `@aws-sdk/client-s3` or local filesystem for blobs; Better Auth (`1.7.2`) + `@better-auth/api-key` + Better Auth organization/admin plugins; Zod (`4.5.4`); `web-tree-sitter` + `@tree-sitter-grammars/tree-sitter-hcl` (WASM) for `.tf`/`.tfvars` parsing; Vitest (`4.1.11`) + `@nuxt/test-utils` |
| **Deployment Model** | Dual-mode: (1) self-hosted container via `Dockerfile` / `docker-compose.prod.yml` (`DB_DRIVER=node`, `STORAGE_DRIVER=local` or `s3`), or (2) serverless on Vercel (`vercel.json`, `DB_DRIVER=neon`, `STORAGE_DRIVER=s3` targeting S3/R2/B2, external cron via `CRON_SECRET`) |
| **TFC Compatibility Level** | **None (`backend "http"` only).** Explicitly declares it is *not* Terraform Cloud (`README.md`, `docs/superpowers/specs/2026-09-04-statesman-design.md` §1): no `cloud {}` block, no TFE API (`/api/v2/*`), no remote execution, no policy engine, no drift detection. Implements only Terraform/OpenTofu's 5-operation `http` backend plus proprietary `/api/vars/*` and `/api/checkout/*` endpoints for variable/config delivery. |

---

## Architecture & Best Design Decisions

### 1. Metadata / Blob Split & Write-Ordering Invariant
- **Split storage (`server/db/schema.ts`, `server/storage/`, `server/services/state.ts`)**: PostgreSQL holds authoritative metadata (`organization`, `project`, `state_version`, `project_state`, `state_lock`, `audit_log`, `environment`, `variable`, `repository_link`), while an object store (`StateStore` interface in `server/storage/types.ts`) stores opaque encrypted bytes under `${orgSlug}/${projectSlug}/${versionId}.tfstate.enc` using ULID version IDs (`server/services/state.ts`).
- **Crash-safe write ordering**: `writeState` (`server/services/state.ts`) strictly executes **(1) `store().put(...)` encrypted blob -> (2) `INSERT state_version` -> (3) `UPSERT project_state.current_version_id` -> (4) best-effort `audit_log`**.
  - Failure after step 1 leaves an unreferenced orphan blob (harmless, swept later) rather than a dangling pointer (which would cause Terraform to see 404 and plan a full recreate).
  - Audit insertion (`recordAuditBestEffort` in `server/api/tf/[org]/[project]/index.ts`) is deliberately non-fatal after the state pointer moves, because returning HTTP `500` causes Terraform to retry and create duplicate versions.
- **Database-enforced current-version protection**: `project_state.current_version_id` uses `onDelete: 'restrict'` referencing `state_version.id` (`server/db/schema.ts`), guaranteeing retention can never delete the active state version.
- **Orphan sweep race protection (`server/services/retention.ts`)**: Retention keeps the last `N` versions **and** everything from the last `D` days (whichever is greater, overridable per project), deletes DB rows before blobs, and enforces an `ORPHAN_GRACE_MS = 60 * 60 * 1000` (1 hour) grace period by decoding the ULID timestamp from the blob key (`decodeTime(name)`). An in-flight write whose blob exists before its DB row is never swept prematurely.

### 2. Mandatory Encryption at Rest & AAD Row-Binding
- **AES-256-GCM mandatory (`server/utils/crypto.ts`, `server/utils/env.ts`)**:
  - Wire format: `[12-byte random IV][16-byte GCM auth tag][ciphertext]`.
  - Key is a single 32-byte base64 `STATESMAN_ENCRYPTION_KEY` held only in environment variables (never in DB or object storage). The server refuses to boot if missing or not 32 bytes (`server/utils/env.ts`, verified by `tests/e2e/boot.test.ts`).
  - Encryption occurs *before* `StateStore.put()`, so anyone with `s3:GetObject` / bucket access only sees ciphertext (closing S3 SSE's transparent-decryption gap).
- **Associated Authenticated Data (AAD) for variables (`server/services/variables.ts`, `server/utils/crypto.ts`)**:
  - While state blobs pass no AAD, encrypted variables pass `variableAad(environmentId, name)` to `seal()` and `open()`. Moving a sealed variable ciphertext between rows or environments causes decryption to fail loudly.
  - Variable ciphertexts are stored as base64 `text` (`value_sealed`), not `bytea`, specifically to avoid driver divergence with Neon's HTTP JSON transport (`server/db/schema.ts`).
  - Corrupted JSON decryption catches `JSON.parse` errors and throws a generic message because V8's `SyntaxError` quotes the plaintext (`server/services/variables.ts`).
- **Two-tier startup validation & unauthenticated `/api/health` (`docs/superpowers/specs/2026-09-04-statesman-design.md` §10b, `server/api/health.ts`)**:
  - Tier 1 (Zod env parse) is always fatal at boot; refuses `STORAGE_DRIVER=local` when `VERCEL` or `AWS_LAMBDA_FUNCTION_NAME` is set.
  - Tier 2 (encryption key round-trip, `SELECT 1`, migration table check, blob store write/read/delete probe under `.statesman-healthcheck/<ulid>`) is fatal on long-running containers, skipped at serverless cold start, and exposed on demand via unauthenticated `GET /api/health` with redacted output (check name + pass/fail + ms only).

### 3. Serverless-Safe HTTP Backend & Atomic Locking
- **Avoiding WebDAV `LOCK`/`UNLOCK` verbs (`server/api/tf/[org]/[project]/index.ts`, `lock.ts`, `docs/backend-config.md`)**:
  - Because CDN/serverless proxies often strip or reject non-standard WebDAV `LOCK`/`UNLOCK` HTTP methods, Statesman exposes locking on `/api/tf/:org/:project/lock` using standard `POST` (acquire) and `DELETE` (release), while still accepting `LOCK`/`UNLOCK` on both base and `/lock` paths for backwards compatibility.
- **Database row lock, never advisory locks (`server/services/lock.ts`)**:
  - Single-statement atomic `INSERT INTO state_lock ... ON CONFLICT (project_id) DO NOTHING RETURNING *`. Works identically on `pg` Pool and transactionless Neon HTTP.
  - Explicitly rejects Postgres session advisory locks because serverless connections are short-lived and a held lock *should* outlive a crashed runner until `force-unlock`.
- **Exact Terraform HTTP error contract (`server/api/tf/[org]/[project]/index.ts`, `tests/e2e/scenario.ts`)**:
  - Returns raw `LockInfo` JSON directly on `423` (lock conflict) and `409` (write lock ID mismatch) — *not* wrapped in an h3/API error envelope — because Terraform's `httpClient.Lock` unmarshals top-level `ID` from the raw body to display `already locked: ID=<id>`.
  - `GET` on an empty project returns `404` (which Terraform treats as "no state yet"), whereas an unknown project also returns `404` *only after* authentication (`authenticateTf` runs first to prevent unauthenticated project enumeration).
  - Projects are never auto-created on first write, preventing a backend URL typo from silently splitting state.

### 4. Version History, Client-Side Diffs & Append-Only Rollbacks
- **Path-wise JSON diff (`app/utils/diff.ts`, `app/pages/projects/[org]/[project]/diff.vue`, `server/api/ui/versions/[id].get.ts`)**:
  - The server decrypts each requested version (`GET /api/ui/versions/:id`) and parses JSON opportunistically (falling back to `{ json: null, raw }` because Terraform state is treated as an opaque document).
  - `diffJson(a, b)` flattens both JSON documents into sorted dot-delimited leaf paths (explicitly recording empty `{}` and `[]` as leaves so `{}` -> `[]` is visible) and emits `{ kind: 'add' | 'remove' | 'same', path, value }` lines rendered by `app/components/StateDiff.vue`.
- **Append-only rollback (`server/services/state.ts`)**:
  - `rollbackTo` refuses if a state lock is held (HTTP `409` via typed `RollbackError`), reads the historical blob, and writes a *new* immutable `state_version` with a new ULID. History is never mutated or truncated.

### 5. Two-Tier RBAC, Scoped Tokens & "Use-Time Creator Ceiling"
- **Closed accounts & two-level RBAC (`README.md`, `server/db/schema.ts`, `shared/project-permissions.ts`)**:
  - No public signup (`disableSignUp: true`); first account is always `admin`, subsequent accounts default to `member` (`pnpm user:create` only needs `DATABASE_URL` + `BETTER_AUTH_SECRET`, never the encryption key).
  - Deployment `admin` sees all projects; `member` sees only projects where they hold a project role (`viewer`, `editor`, `owner` — reusing Better Auth's organization plugin tables renamed to `project_access` / `project_member`). Non-members get `404` (no existence leak).
- **Scoped API tokens with strict 401 vs. 403 separation (`server/utils/tf-auth.ts`)**:
  - Terraform CLI sends API keys (`sm_...`) as the HTTP Basic Auth password (splitting on the *first* colon only so keys containing colons aren't truncated).
  - `authenticateTf` deliberately omits `permissions` when calling Better Auth's `verifyApiKey`, because Better Auth collapses permission misses into `valid: false` (`401`). Statesman keeps `401` strictly for bad/expired/rate-limited credentials and returns `403` for out-of-scope project or missing action — preventing operators from rotating healthy keys on a permissions error.
  - `TokenScope` is a discriminated union (`{ kind: 'all' } | { kind: 'projects', projects: string[] }`) with exact string equality on `org/project` (never prefix matching) and fail-closed parsing (`[]` on missing metadata).
  - State permissions (`read`, `write`, `delete`, `lock`) are separated from `vars: ['read']` (default off).
- **"A token never outranks its creator" (`requireCreatorAccess` in `server/utils/tf-auth.ts`)**:
  - On *every* API token request, Statesman re-checks the token creator's live role on that project (`state:read` >= `viewer`, `state:write` >= `editor`, `vars:read` >= `owner`; `all`-scope tokens require creator to still be `admin`).
  - Removing or demoting an engineer immediately disarms all CI tokens they minted without needing to hunt down and revoke each token (and deleting a user cascades to `apikey` via FK).

### 6. Variables, GitHub Declaration Sync & Local Checkout CLI (DX Highlights)
- **Write-only sensitive variables**: Sensitive by default; never returned in UI table/edit forms even to admins. Only exported on audited `.tfvars`/`.tfvars.json` download (owners/admins or `vars:read` tokens).
- **GitHub App HCL variable discovery (`server/services/sync.ts`, `shared/hcl/`)**: Uses vendored `web-tree-sitter` + `tree-sitter-hcl` WASM (`server/assets/wasm/`) to parse `variable` blocks from linked repos and flag undeclared/missing variables.
- **Non-secret backend settings with credential-name denylist (`docs/backend-config.md`)**: Refuses saving keys like `access_key`, `secret_key`, `*_token`, `*_password` into unencrypted backend settings while allowlisting `key`, `kms_key_id`, `workspace_key_prefix`.
- **`statesman` checkout CLI (`docs/cli.md`)**: `statesman status` / `statesman pull` renders gitignored `.tfvars`, `backend.*.hcl`, and `.env.*` files per environment with semantic HCL diffing (ignoring key order/whitespace) and CI drift exit codes (`0` clean, `1` drift, `2` error).

---

## Limitations & What to Avoid

1. **No native `cloud {}` / TFE protocol or remote execution**:
   - Only supports `backend "http"`. Users cannot use `terraform login`, `cloud {}` blocks, remote runs, speculative PR plans, streaming logs, or TFC state-version upload URLs.
2. **Serverless request body size & timeout pitfalls (`docs/deploy-vercel.md`)**:
   - Because Terraform's `http` backend `POST`s the entire raw state JSON synchronously through the API handler (`readRawBody(event, false)` -> encrypt in memory -> S3 `PutObject`), deploying on Vercel hits Vercel's hard serverless request body cap (4.5 MB on standard Serverless Functions) and function execution timeout. Statesman explicitly warns: *"A state file above that cap cannot be written, and Terraform will report the platform's error rather than one of ours. Large monoliths belong on the Docker deployment."*
   - Note: By contrast, native TFC (`cloud {}` / TFE API v2) avoids this entirely by having `POST /workspaces/:id/state-versions` return a **presigned direct-upload URL** (`hosted-state-upload-url`) — or streaming directly to R2!
3. **Single static encryption key with no key rotation or envelope encryption (`README.md`, `server/utils/crypto.ts`)**:
   - All state blobs and variables are encrypted directly with one static env-var key (`STATESMAN_ENCRYPTION_KEY`) with no key version prefix or DEK/KEK envelope wrapping. Rotating the key requires an offline re-encryption migration of every blob and variable row, and losing the env var permanently destroys all state.
4. **Full plaintext state decrypted & shipped to browser for diffs (`server/api/ui/versions/[id].get.ts`, `app/pages/projects/[org]/[project]/diff.vue`)**:
   - Comparing two large state versions fetches **both** full decrypted JSON documents to the browser and flattens them client-side. This causes memory/bandwidth spikes for multi-MB states and exposes every plaintext secret in the state file to the browser (even to `viewer` roles, whereas sensitive variables are hidden in the UI).
   - Also, `diffJson` indexes arrays by position (`0`, `1`, ...), so inserting an item into Terraform's `resources` array produces noisy positional diffs rather than keying by Terraform resource address (`module.x.aws_s3_bucket.y`).
5. **External Neon/Postgres + S3 + Vercel Cron coupling & doc drift**:
   - Neon's HTTP driver lacks multi-statement SQL transactions (forcing awkward denormalization like storing `declared` variables as a JSONB column and single-statement lock workarounds).
   - Serverless retention requires an external HTTP cron with `CRON_SECRET`; notably, `docs/deploy-vercel.md` documents a `crons` entry in `vercel.json`, yet the actual `vercel.json` at commit `01b560f` omits `crons` — an easy operational footgun where buckets grow unbounded.
6. **Creator-tied tokens as a double-edged sword for single-org CI**:
   - Tying CI tokens to an individual user's live role ("creator ceiling") is great for human-owned tokens, but when an engineer leaves the company and their account is deleted (`ON DELETE CASCADE` on `apikey`), every production CI pipeline using tokens they created breaks immediately unless teams use dedicated service/team accounts.

---

## Integration & E2E Test Suites

Statesman uses **Vitest (`4.1.11`)** (`vitest.config.ts`, Node environment, 60s timeout) with `@nuxt/test-utils/e2e` and a real Postgres + MinIO Docker Compose stack (`pnpm dev:setup`). Suites share one test DB and isolate themselves by unique organization slugs (`tests/protocol/helpers.ts`).

### Exact Test Directories & Files Verified
- **Unit tests (`tests/unit/*.test.ts`)**: 30+ focused suites including `crypto.test.ts` (AES-256-GCM seal/open, tamper detection, AAD mismatch), `env.test.ts` (bool parsing, serverless guard), `cron-auth.test.ts`, `health-redaction.test.ts`, `last-admin.test.ts`, `last-owner.test.ts`, `project-can.test.ts`, `tfvars-golden.test.ts`, `wasm-vendored.test.ts` (fails if committed WASM assets drift from `node_modules`), and CLI unit tests (`cli-*.test.ts`).
- **Protocol tests (`tests/protocol/*.test.ts`)**: Direct handler invocation (via Nitro globals shim `tests/ui/nitro-globals.ts`) against real Postgres:
  - `tests/protocol/endpoints.test.ts` & `state.test.ts` — full HTTP backend state lifecycle
  - `tests/protocol/lock.test.ts` — 20-way concurrent `Promise.all(acquireLock(...))` proving exactly 1 succeeds, wrong-ID release rejected, force-release
  - `tests/protocol/tf-auth.test.ts` & `token-ceiling.test.ts` — 401 vs. 403 separation, scope exact-match, creator demotion/removal/deletion immediately disarming tokens
  - `tests/protocol/rollback.test.ts`, `retention.test.ts`, `retention-cron.test.ts`, `archived.test.ts`, `vars-delivery.test.ts`, `checkout.test.ts`
- **Integration & Conformance tests (`tests/integration/*.test.ts`)**:
  - `tests/integration/storage.conformance.ts` + `storage.test.ts` — shared conformance suite (`conformsToStateStore`) testing missing keys, byte round-trip, prefix listing isolation, idempotent deletes, and **5 MB payload round-trip** across both `LocalStore` and `S3Store` (MinIO)
  - `health.test.ts`, `members.test.ts`, `project-access.test.ts`, `project-settings.test.ts`, `route-roles.test.ts`, `sync.test.ts`, `webhook.test.ts`, `github-routes.test.ts`, `users-service.test.ts`, `variables-service.test.ts`
- **UI API tests (`tests/ui/*.test.ts`)**: `api.test.ts`, `diff.test.ts`, `lock.test.ts`, `projects-create.test.ts`, `session.test.ts`, `tokens.test.ts`, `variables.test.ts`, `backend.test.ts`.
- **End-to-End tests against real `terraform` binary (`tests/e2e/*.test.ts`)**:
  - `tests/e2e/scenario.ts` + `terraform-local.test.ts` + `terraform-s3.test.ts` — boots the real Nuxt/Nitro server twice (once per storage driver), creates an admin + browser session + project via HTTP API + scoped API key, then runs real `terraform init`, `apply`, `output`, `plan -detailed-exitcode`, second `apply` (verifying append-only version history), **inspects raw blob bytes in storage to assert plaintext `"terraform_data"` is absent**, acquires an external lock to verify HTTP `423` raw `LockInfo` JSON produces `already locked: ID=<holder>` in Terraform CLI stderr, verifies recovery after unlock, and runs `destroy`.
  - `tests/e2e/boot.test.ts` — builds the production Nitro server (`server/index.mjs`), spawns it with missing/truncated `STATESMAN_ENCRYPTION_KEY` and missing `BETTER_AUTH_SECRET`, and asserts exit code `1` *without* printing `"Listening on"` (regression test for an async startup plugin swallowing errors), plus a positive control run.
  - `tests/e2e/variables.test.ts` & `tfvars-fidelity.test.ts` — downloads `.tfvars` / `.tfvars.json` over HTTP and verifies real `terraform apply` parses tricky edge cases (quotes, backslashes, `\r\n`, control chars, `${...}` / `%{...}` interpolation escaping, unicode, nested maps/lists) identically back via `jsonencode`.
  - `tests/e2e/checkout-cli.test.ts` — builds the CLI and runs `statesman pull` / `status` with real `terraform` across two environments.

### Reusable Test Ideas for Our Service
1. **Real Terraform CLI acceptance harness** parameterized over fixtures (for us: `cloud {}` / TFE API v2 `init`, `plan`, `apply`, `destroy`, remote state locking, and large state uploads).
2. **Ciphertext verification in R2**: After `terraform apply`, read the raw object directly from R2 and assert known plaintext resource strings do *not* appear in stored bytes.
3. **20-way concurrent lock stress test**: Fire 20 parallel lock acquisitions against our Durable Object workspace coordinator and assert strictly 1 succeeds and 19 return the exact lock holder payload.
4. **`tfvars` escaping fidelity test against real Terraform**: Round-trip nasty HCL strings (`${...}`, `%{...}`, quotes, control chars, unicode) through real `terraform` `jsonencode` output.
5. **Strict 401 vs. 403 & token-scope exact-match matrix** + **unauthenticated healthcheck redaction test**.

---

## Concrete Takeaways for Our Service

1. **Avoid the serverless request-body limit completely via TFE v2 presigned/direct R2 uploads & streaming**:
   - Statesman's biggest serverless pitfall is proxying raw state uploads synchronously through Vercel's 4.5 MB body cap. Our Cloudflare Workers service implements native TFC (`cloud {}`) state versions, where `POST /api/v2/workspaces/:id/state-versions` can return a presigned R2 PUT URL (or stream `request.body` directly into R2, since Workers support streaming up to 100 MB–500 MB+ depending on plan without buffering the entire payload in memory).
2. **Upgrade Statesman's encryption design to envelope encryption (DEK per state version / variable + KEK in Secrets Store / KMS)**:
   - Adopt Statesman's mandatory application-layer AES-256-GCM before R2 `put()` and **AAD binding** (`workspaceId:versionId` for state blobs, `workspaceId:varId` for variables) using Web Crypto (`crypto.subtle`).
   - Fix Statesman's v1 limitation by storing a `key_version` + wrapped per-object DEK header so we can rotate the KEK in Cloudflare Secrets Store without re-encrypting every historical R2 object.
3. **Adopt the crash-safe write ordering & ULID orphan grace period**:
   - Always write encrypted state to R2 *before* committing the state-version row and updating the workspace's current-version pointer in Durable Object SQLite / D1, and enforce a 1-hour grace window (via ULID timestamp) in scheduled R2 orphan sweeps.
   - Make audit logging best-effort after state pointer commit so transient audit failures never trigger duplicate Terraform retries.
4. **Use Durable Objects for state locks instead of Postgres row hacks**:
   - Statesman's `INSERT ... ON CONFLICT DO NOTHING` works well for stateless serverless Postgres, but our per-workspace **Durable Object** (with SQLite storage) gives us single-threaded, strongly consistent, zero-race lock acquisition that persists across Worker cold starts and naturally integrates with run queuing and cancellation.
5. **Separate human vs. service/team tokens, and keep strict 401 vs. 403**:
   - Adopt Statesman's clean separation of `401` (invalid/expired/revoked token) vs. `403` (valid token lacking workspace scope or action), discriminated-union fail-closed scopes, and exact string matching.
   - For **human user tokens**, adopt Statesman's live creator-ceiling check (if a user is removed from Cloudflare Access or demoted, their personal tokens immediately stop working). For **CI/automation**, also support **team/workspace-owned service tokens** so offboarding an engineer doesn't break production pipelines.
6. **Build Terraform-aware, secret-redacting server-side state diffs**:
   - Unlike Statesman's client-side `diffJson` (which ships full plaintext state to the browser and diffs arrays by index), compute state version diffs **server-side** keyed by Terraform resource address (`module...type.name[key]`), and scrub `sensitive_attributes` / secret outputs before sending diff payloads to the UI.
7. **Mirror Statesman's operational polish**:
   - Never auto-create workspaces on typos (fail loudly with 404 after auth), keep rollback append-only (creating a new state version), expose a redacted health endpoint, keep sensitive variables write-only in the UI, and support scheduled retention via Cloudflare Workers Cron Triggers (built-in, no external cron drift).

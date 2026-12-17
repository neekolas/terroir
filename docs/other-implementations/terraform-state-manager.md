# Terraform State Manager

## Overview & Metadata

- **Repository:** [github.com/bmanojlovic/terraform-state-manager](https://github.com/bmanojlovic/terraform-state-manager)
- **License:** **AGPL-3.0** ([`LICENSE`](https://github.com/bmanojlovic/terraform-state-manager/blob/main/LICENSE)) — strong network copyleft.
- **Language / Stack:** TypeScript Cloudflare Worker using **Hono** (`hono@^4.13.23`, `esbuild`, `wrangler@^4.151.2`) + a separate **Python** admin & backup CLI (`cf_tsm` / `tsm-admin`, `setup.py`, `cf_tsm/`). No web UI.
- **Cloudflare Primitives Used (`wrangler.toml-example`):**
  - **Cloudflare Workers** (single Worker entrypoint, `src/index.ts`)
  - **D1** (`DB` binding — stores `locks`, `config`, and `auth` tables via `migrations/0001..0003`)
  - **R2** (`BUCKET` binding — stores active state blobs, immutable `.history/<timestamp>` snapshots, and legacy `.N` objects)
  - **No Durable Objects, no Cloudflare Containers, no Workflows, no KV, no Queues, no Cloudflare Access.**
- **TFC Compatibility Level:** **None for native `cloud {}` (`tfe.v2`).** Implements only the generic Terraform `http` backend (`GET`/`POST`/`DELETE` on `/api/v1/states/:projectName/*`, plus `LOCK`/`UNLOCK`/`POST`/`DELETE`/`GET` on `/api/v1/lock/:projectName/*` and `/api/v1/unlock/:projectName/*` compatibility aliases) with zero remote execution.

---

## Architecture & Best Design Decisions

### Streaming Chunked AES-256-GCM Encryption & Zero-Downtime Key Rotation (`src/stateCrypto.ts`, `src/stateManager.ts`)
Terraform State Manager's standout engineering contribution is its **constant-memory streaming AEAD encryption** (`TSM1`) over R2:
- **Wire Format (`src/stateCrypto.ts#L3-L12`):**
  - Header: `"TSM1" | 0x01 | keyIdLen (1B) | keyId | noncePrefix (8B)`
  - Chunks (64 KiB plaintext each): `AES-256-GCM(key, iv = noncePrefix || uint32_be(i), aad = header || uint32_be(i) || lastFlag, plaintext_i)` → `ciphertext_i || 16B tag`.
  - Binding `header`, chunk index `i`, and `lastFlag` into AAD prevents chunk reordering, truncation, and cross-object splicing.
- **Streaming Upload & Download Without Worker Isolate OOM (`src/stateManager.ts#L321-L459`, `L600-L627`):**
  - Uploads with `Content-Length` compute exact ciphertext length via `encryptedLength(plainLength, keyId)` and pipe through `encryptStream(keyring)` → `FixedLengthStream` directly into `env.BUCKET.put(...)`, avoiding buffering large states into Worker memory.
  - Downloads perform a cheap ranged header read (`range: { offset: 0, length: 270 }`) to detect legacy plaintext vs `TSM1` ciphertext, followed by an **ETag-pinned conditional read** (`bucket.get(key, { onlyIf: { etagMatches: etag } })`, up to 3 retries) so concurrent writes cannot mix headers and bodies across versions.
  - Before emitting HTTP `200`, the Worker **primes and authenticates chunk 0** so bad keys/corrupted headers fail cleanly with JSON `500`. Remaining chunks pipe through `FixedLengthStream(plainLength)`, ensuring a mid-stream tag failure aborts the HTTP response instead of delivering a valid-looking truncated `200`.
- **Built-in Key Rotation:** Writes use `STATE_KEY` + `STATE_KEY_ID` (default `k1`); previous keys are kept as `STATE_KEY_<oldid>` secrets and loaded into a read keyring (`loadKeyring`). Objects written before encryption was enabled remain readable transparently (`legacy` mode) and upgrade on next write.

### Immutable R2 History Keys & Borg-Style Pruning (`src/stateHistory.ts`, `src/retention.ts`)
- Replaced an early `.1`→`.2`→`.N` copy-shifting scheme with **write-once immutable history keys**: before overwriting `<project>/<state>`, the Worker archives the current object once (byte-identical ciphertext, preserving ETag) to `<project>/<state>.history/<YYYYMMDDTHHMMSSmmmZ>`.
- Reserved-path guard: `POST` and `DELETE` against any path containing `.history/` are rejected (`400 Reserved state path`), while `GET` remains readable for project users.
- Pruning implements **`borg prune` retention rules** (`keepWithinDays: 7`, `keepLast: 10`, `keepDaily: 30`, `keepWeekly: 12`, `keepMonthly: 24`, `keepYearly: 5` stored in D1 `config`), keeping cost strictly `O(1)` per write (1 `get` + 1 history `put` + 1 state `put` + 1 `list` + at most 1 batched `delete`).
- **Incremental Content-Addressed Off-Cloud Backups (`cf_tsm` CLI):** `GET /api/v1/states?detail=1` returns `{key, etag, size, uploaded}` purely from R2 `list()` (zero object reads), and `GET /api/v1/states/:project/*` returns `X-State-Etag` matching the exact served bytes so `tsm-admin state backup` downloads each immutable version only once into a content-addressed local repo and records a server-side `backup-receipt` gating legacy history migration.

### Lightweight Zero-Dependency OpenTelemetry (`src/telemetry.ts`)
Exports OTLP/HTTP JSON traces (server span + R2/D1 client spans) and metrics (request counts/durations, crypto outcomes) with zero external packages while strictly excluding state bodies, SQL text, credentials, and R2 object keys.

### Auth & Password Hashing (`src/authMiddleware.ts`, `src/utils.ts`)
- Admin bootstrap/operations use a deployment `AUTH_TOKEN` verified via SHA-256 + `crypto.subtle.timingSafeEqual` (constant-time comparison).
- Project users authenticate via HTTP Basic auth stored in D1 `auth` using **PBKDF2-SHA256** (16-byte random salt, 100,000 iterations, constant-time verify — stronger than the README's outdated "SHA-256" note).
- Properly URL-decodes the `:projectName` segment inside `projectAuth` (`decodeURIComponent`) so percent-encoded path bypasses (e.g., `bet%61`) cannot evade project isolation.

---

## Limitations & What to Avoid

1. **Non-Atomic D1 Locking Race Conditions (`src/lockManager.ts`):**
   - `acquireLock()` executes separate non-transactional D1 queries: `SELECT` → (if stale past TTL) `DELETE` → `INSERT`. Two concurrent `terraform apply` calls can both pass `SELECT` (or race on stale-lock `DELETE`), causing the loser's `INSERT` to throw a SQLite `PRIMARY KEY (project, name)` constraint error — which `acquireLock()` catches and turns into **`500 Internal Server Error`** instead of returning `423 Locked` with the winner's lock info!
   - Stale-lock auto-takeover (`isLockStale`) deletes locks automatically based on `Created` age; if a long `terraform apply` (e.g., RDS/EKS creation) exceeds the TTL, another run can silently steal the lock mid-apply and corrupt infrastructure.
2. **State Writes Do NOT Enforce Locks, Serial, Lineage, or Serialization (`src/stateManager.ts`):**
   - `POST /api/v1/states/:projectName/*` **never checks the D1 `locks` table or Terraform's `?ID=` lock query parameter!** Any authenticated project user can overwrite a locked state file.
   - `setState()` performs `archiveCurrentVersion()` (read + put) then `BUCKET.put()` with **zero per-workspace serialization** — concurrent writes can interleave, lose archived revisions, or silently overwrite newer state with older state.
   - Performs **zero state JSON validation** (`version`, `serial`, `lineage`, `Content-MD5` are not checked at all).
3. **No Durable Objects — Illustrates Why D1 Alone Is Wrong for Terraform Coordination:** Putting locks in D1 without single-writer DO coordination forces race-prone multi-step SQL and leaves R2 state writes completely unserialized.
4. **Coarse Auth/RBAC & No Audit Log:**
   - Only binary `admin` vs per-project `user` (`user.project === projectName`). Non-admin project users have full read, write, lock, unlock, and **delete** access on every state in their project (no `viewer`/`planner`/`applier` separation, no per-workspace scoping).
   - No audit log table — only `last_login` on the `auth` table.
   - Every Basic-auth request runs 100,000-iteration PBKDF2 + a D1 `UPDATE auth SET last_login` write on every single Terraform HTTP call (expensive under Workers CPU limits and chatty Terraform operations).
   - Optional encryption (`STATE_KEY` unset silently writes plaintext with only a log warning, rather than failing closed in production).
5. **No Remote Execution, No TFC `cloud {}`, No UI, No Rollback API:** Strictly a passive HTTP state store + Python admin CLI; rollback requires manually fetching a `.history/<ts>` key and pushing it back.
6. **AGPL-3.0 License:** Strong copyleft restricts direct code reuse in non-AGPL derivatives.

---

## Cloudflare Primitives Breakdown

| Primitive | Binding | Role in Terraform State Manager | Why Chosen |
| --- | --- | --- | --- |
| **Workers** | `src/index.ts` (Hono) | HTTP backend API, Basic/Bearer auth, streaming `TSM1` AEAD encryption/decryption, borg retention pruning, ZIP backup streaming, OTLP telemetry | Stateless edge HTTP server with Web Streams + WebCrypto |
| **D1** | `DB` (`migrations/0001..0003`) | `locks` table (`PRIMARY KEY (project, name)`), `config` key-value table (retention rules, lock TTL, backup receipts), `auth` users table | Simple SQL persistence without DOs (at the cost of lock/write races) |
| **R2** | `BUCKET` | Active state files (`<project>/<path>`), immutable `.history/<YYYYMMDDTHHMMSSmmmZ>` revisions, legacy `.N` backups | Cheap, large-object storage supporting ranged GETs and conditional `etagMatches` |
| **Durable Objects / Containers / Workflows / Access** | **Not used** | N/A | Minimizes moving parts for a state-only HTTP backend |

---

## Integration & E2E Test Suites

Terraform State Manager uses a three-layer test suite combining **`@cloudflare/vitest-pool-workers`**, live **`wrangler dev`** API tests, real **`terraform`/`tofu`** shell tests, and **pytest** for the Python CLI:

- **Layer 1 — Worker Unit/Runtime Tests (`vitest.config.mts`, `npm test`):**
  - Uses **`@cloudflare/vitest-pool-workers@^0.23.0`** (`cloudflareTest` + `readD1Migrations('./migrations')`) with `test/apply-migrations.ts` lazily importing `cloudflare:test` (`applyD1Migrations(DB, TEST_MIGRATIONS)`) so tests run inside real `workerd` with local Miniflare D1 and R2 bindings!
  - Spec files in `test/`: `stateCrypto.spec.ts` (streaming chunked AEAD, key rotation, truncation/tamper checks), `stateManager.spec.ts`, `getstate.spec.ts`, `history.spec.ts`, `retention.spec.ts`, `lockManager.spec.ts`, `authMiddleware.spec.ts`, `userManager.spec.ts`, `listdetail.spec.ts`, `telemetry.spec.ts`, `utils.spec.ts`, `index.spec.ts`.
- **Layer 2 — Live `wrangler dev` Integration Tests (`vitest.integration.config.mts`, `npm run test:integration`):**
  - `test/integration/api.spec.ts`: Runs standard Vitest against a locally running `npx wrangler dev --local --port 8787` instance covering `/config/init`, user CRUD, state PUT/GET, and lock acquire/release.
- **Layer 3 — Real `terraform`/`tofu` E2E (`test/terraform/`):**
  - `test/terraform/ci-terraform-test.sh` + `test/terraform/run-terraform-test.sh` + `test/terraform/main.tf`: Launches `wrangler dev --local` inside its own `setsid` process group (clean teardown via `kill -- -$PGID`), applies local D1 migrations, and drives stock `terraform` (or `tofu`) through `init` → `apply` → idempotent no-op `apply` → `output -raw` → `destroy` → verify lock released, explicitly testing the `/unlock/` alias and streaming state round-trip.
- **Layer 4 — Python CLI Tests (`tests/`):**
  - `tests/test_locking.py` + `tests/unit/test_{download,incremental,migrate,redaction,retention_cli}.py` covering the `cf_tsm` CLI backup/retention/migration workflows.

---

## Concrete Takeaways for Our Service

1. **Adopt Streaming Chunked AEAD (`TSM1`-style) + Keyring Rotation for Large R2 State Files:** Piping `ReadableStream` → 64 KiB chunked AES-256-GCM (with `header || chunkIndex || lastFlag` AAD and key ID header) → `FixedLengthStream` → R2 lets our Workers handle huge Terraform states (100+ MiB) without hitting the 128 MB isolate memory limit, while supporting seamless zero-downtime key rotation (`STATE_KEY_<id>`) and authenticating chunk 0 before sending `200`.
2. **Use ETag-Pinned Reads & Immutable Timestamped/Versioned R2 Keys:** Never rewrite history keys on new uploads (`O(1)` writes), pair ranged header detection with `onlyIf: { etagMatches }` so concurrent writes never corrupt reads, and apply `borg prune`-style tiered retention rules rather than a flat version count.
3. **Never Put Terraform Locks in D1 Alone:** `lockManager.ts` + `stateManager.ts` is a textbook warning: D1 cannot serialize lock acquisition + state archival + state write atomically across edge PoPs without race conditions. Keep locks, lock-ID verification on state writes, serial/lineage validation, and revision pointer updates strictly serialized inside a **per-workspace SQLite Durable Object**, with R2 holding the encrypted immutable blobs.
4. **Reuse the `@cloudflare/vitest-pool-workers` + `readD1Migrations` Setup Pattern:** Their `vitest.config.mts` + lazy `import('cloudflare:test')` in `test/apply-migrations.ts` is a clean template for fast in-`workerd` Worker/D1/R2/DO tests alongside a real-`terraform` E2E suite.
5. **Avoid PBKDF2-per-Request & Unenforced Encryption:** Authenticate API/CI tokens via high-entropy opaque bearer tokens stored as SHA-256 hashes (not PBKDF2 Basic auth on every Terraform request) + Cloudflare Access JWTs for humans, and always fail closed if encryption keys are absent in production.

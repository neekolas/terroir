# Engineering Architecture & Design Specification (v1.0)

*Last Updated: December 16, 2026*

This directory contains the complete technical design for **tfclone v1.0** — a self-hosted, single-organization Terraform Cloud alternative built natively on Cloudflare Workers (`workerd`), SQLite-backed Durable Objects, R2, Workflows, Containers, Secrets Store, D1 (with Global Read Replication & Sessions), and Cloudflare Access.

Every design decision works backwards from the v1.0 Product Requirements ([PRD](../product/prd-1.0.md)), Core User Flows ([user-flows.md](../product/user-flows.md)), and 11 interactive UI Wireframes ([wireframes/index.html](../product/wireframes/index.html)), grounded in our research across nine reference implementations ([docs/other-implementations/](../other-implementations/README.md)) and late-2026 Cloudflare primitives ([cloudflare-primitives.md](../research/cloudflare-primitives.md)).

---

## 1. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Integrations"]
        CLI["Stock Terraform CLI (>1.17)<br/>cloud {} · terraform login · tfe provider"]
        UI["Web UI (TanStack Start + TanStack DB)<br/>Vercel/Linear UI · Virtualized Logs"]
        GH["GitHub Inbound Webhooks<br/>(HMAC-SHA256)"]
    end

    subgraph Edge["Cloudflare Edge & Auth"]
        ACC["Cloudflare Access SSO<br/>Web UI + /oauth/authorize<br/>(Path Bypass on /api/v2/*, /.well-known/*, /webhooks/*)"]
        API["Control Plane Worker (workerd)<br/>/.well-known/* · /api/v2/* · /signed/* · /webhooks/github · /ws"]
    end

    subgraph BoundedGlobal["Bounded Global Control State (<50 MB)"]
        D1[("D1 (Global Read Replication)<br/>env.DB.withSession(bookmark)<br/>Users · Teams · Org Config · Token Hashes<br/>OIDC Config · KEK/SSE-C Keyrings · Directory Index")]
        SS["Cloudflare Secrets Store (65 KB / 100-secret quota)<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>Single active slot in v1.0; v1.1 rotation-ready"]
    end

    subgraph Actors["Noun-per-DO Actor Layer (SQLite Durable Objects)"]
        PDO["ProjectDO (1 per Project)<br/>Project config · Project RBAC · Project VarSets"]
        WDO["WorkspaceDO (1 per Workspace)<br/>Locks · Serial/Lineage CAS · State Index<br/>FIFO Queue · Workspace Vars · Drift · Triggers"]
        RDO["RepoDO (1 per GitHub Repo)<br/>Webhook dedup · Path filters · PR comments · Status dedup"]
        RUNDO["RunDO (1 per Run)<br/>Run/Plan/Apply FSM · Approvals<br/>Hot chunked log WS & CLI STX/ETX"]
        VSDO["VariableSetDO (1 per VarSet)<br/>Encrypted vars · Global/Project/Workspace scopes"]
        HUB["OrgHubDO (WS Sync Hub)<br/>Hibernated WebSockets · RBAC-filtered deltas & tombstones"]
        AUDIT["AuditSinkDO<br/>Async batching audit writer"]
    end

    subgraph Execution["Durable Execution & Ephemeral Runners"]
        WF["Cloudflare Workflows<br/>RunWorkflow · DriftWorkflow<br/>OrphanSweepWorkflow (v1.1: KeyRotationWorkflow)"]
        CONT["RunnerDO (Cloudflare Container)<br/>Single lean tf-runner · standard-1 · linux/amd64<br/>Startup TF >1.17 install (SHA-256 + sig verified)<br/>Injected backend 'http' -> WorkspaceDO · Zero R2 keys"]
    end

    subgraph UnboundedR2["Unbounded & Immutable Blob Storage (R2)"]
        R2S[("R2: STATE_BUCKET<br/>Raw .tfstate JSON<br/>Native R2 SSE-C (ssecKey)<br/>Write-once onlyIf")]
        R2A[("R2: ARTIFACTS_BUCKET<br/>Config tarballs · Plan binaries<br/>Redacted diffs · Framed gzipped logs + .idx")]
        R2U[("R2: AUDIT_BUCKET<br/>Immutable audit/YYYY/MM/DD/HH/*.jsonl.gz<br/>Daily manifests · Webhook archives")]
    end

    CLI --> ACC --> API
    UI --> ACC
    GH --> ACC

    API <--> D1
    API --> SS
    API <--> PDO & WDO & RDO & RUNDO & VSDO & HUB
    API --> WF

    WF <--> WDO & RUNDO & VSDO & RDO
    WF --> CONT
    CONT -->|"backend 'http' (tfc_exec_ token)<br/>LOCK / GET / POST / UNLOCK"| WDO
    CONT -->|"terraform -json NDJSON + ANSI chunks"| RUNDO

    WDO <-->|"Zero-copy ssecKey stream"| R2S
    RUNDO -->|"Archive logs + .idx"| R2A
    WF <--> R2A
    WDO & PDO & RDO & RUNDO & API -.->|"Async audit events"| AUDIT --> R2U
    WDO & PDO & RUNDO & VSDO -.->|"Compact projections"| HUB -->|"Multiplexed WS"| UI
```

---

## 2. Locked-In Architectural Decisions (ADRs)

| # | Decision | Choice Locked In | Key Rationale |
| --- | --- | --- | --- |
| **ADR-1** | **Actor Topology** | **Noun-per-DO SQLite Actor Model** (`ProjectDO`, `WorkspaceDO`, `RepoDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`) | Isolates contention per noun (e.g., busy monorepo webhook bursts stay inside one `RepoDO`; workspace locks/CAS stay single-threaded inside `WorkspaceDO`; hot log streaming stays inside `RunDO`). |
| **ADR-2** | **Users & Org Config Storage** | **Bounded D1 (`<50 MB`) with Global Read Replication + Sessions/Bookmarks** (`env.DB.withSession(bookmark)`) | Worldwide auth/token/team lookups hit regional read replicas (~1–5 ms) instead of crossing oceans to a singleton `OrgDO`; `X-TFClone-D1-Bookmark` / cookie + WebSocket cursor guarantees read-your-writes sequential consistency (`first-primary` on token revocation & security writes). Full pros/cons vs `OrgDO` in [02-actor-state-and-crypto.md](./02-actor-state-and-crypto.md). |
| **ADR-3** | **Unbounded Append-Only Storage** | **R2 exclusively** for Audit Logs, completed run logs, state blobs, plan binaries, config tarballs, and webhook archives | Prevents D1 or any DO SQLite instance from ever approaching the 10 GB storage limit. `AuditSinkDO` batches events into immutable `audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz` segments + daily manifests in R2. |
| **ADR-4** | **Container State Path & State Encryption** | **Option 2: Stock `terraform` `backend "http"` -> `WorkspaceDO` -> Raw `.tfstate` JSON in R2 with Per-Object Native R2 SSE-C (`ssecKey`) Wrapped by Hybrid PQ KEM (`X-Wing`)** | Eliminates custom chunked AEAD framing while keeping zero R2 credentials/keys in containers; each state version gets a fresh 256-bit `ssecKey` (128-bit PQ symmetric security) wrapped under our Hybrid PQ public key (`ML-KEM-768 + X25519`); keeping `pq_kek_id` on every record lets v1.1 `KeyRotationWorkflow` re-wrap 32-byte keys in SQLite without re-copying R2 blobs or migrating schemas; break-glass CLI/runbook decapsulates the `ssecKey` and uses stock `aws s3api` or stock `terraform`. |
| **ADR-5** | **Unified Hybrid Post-Quantum Encryption** | **Hybrid PQ KEM (`X-Wing`: `ML-KEM-768 + X25519` -> `AES-256-GCM`)** via native `workerd` `webcrypto_modern_algorithms` (`@noble/post-quantum` for offline CLI) | Protects all at-rest secrets (R2 SSE-C keys, DO SQLite sensitive vars, OIDC RSA private key, webhook secrets, R2 audit keys) against Harvest-Now-Decrypt-Later (HNDL) attacks using a single active Secrets Store private seed slot in v1.0 (`PQ_KEK_PRIV_V1`; automated rotation deferred to v1.1 with zero schema migration via `pq_kek_id`); writers encrypt using only the public hybrid key; TLS 1.3 uses `X25519MLKEM768` in transit. |
| **ADR-6** | **Execution & Orchestration** | **Cloudflare Workflows + Single Lean Ephemeral Cloudflare Container (`containers/tf-runner`)** behind a clean `RunnerProvider` port | Eliminates the 15-min DO alarm wall and `enable_request_signal` apply aborts; `waitForEvent("run_decision")` holds approvals up to 365 days at zero concurrency cost; container resolves and SHA-256/signature-verifies the workspace's pinned `terraform_version` (`>1.17`) on startup (optional R2 cache in `ARTIFACTS_BUCKET`) for zero image rebuilds or `cf deploy` on new Terraform releases; `RunnerProvider` abstraction allows plugging in external Agent Pools / K8s / ECS runners post-1.0. |
| **ADR-7** | **Auth & Dual OIDC** | **Cloudflare Access SSO** (explicit RS256 JWT verification of `Cf-Access-Jwt-Assertion`, never `ctx.access` on Static Assets) + **Self-Hosted TFC OIDC Issuer** + optional Cloudflare `federatedCredential` | Self-hosted `/.well-known/openid-configuration` + static/cached `jwks.json` mints dynamic per-workspace/per-phase `TFC_WORKLOAD_IDENTITY_TOKEN` JWTs for AWS, GCP, Anthropic, OpenAI & custom providers (which Worker-level `oidcToken` bindings cannot encode). |
| **ADR-8** | **Frontend Reactive Sync** | **TanStack Start + TanStack DB (`@tanstack/react-db`)** over a single multiplexed Hibernated WebSocket to `OrgHubDO` + `RunDO`/R2 virtualized log console | Sub-millisecond live joins & optimistic UI with strict server-side RBAC filtering and instant revocation tombstones, keeping multi-MB ANSI/JSON logs completely out of relational sync state. |
| **ADR-9** | **Codebase Modularity & Tooling** | **`pnpm` monorepo, TypeScript end-to-end, strict `oxlint` & `oxfmt`, typed `cloudflare.config.ts`** | Six pure-TS core packages (`domain`, `crypto`, `tfe-protocol`, `rbac`, `oidc`, `runner-port`) statically forbidden by `oxlint` from importing `@cloudflare/*` or `node:*`, cleanly separated from `packages/cf-adapters` and `apps/control-plane`. |

---

## 3. Document Suite & Reading Guide

| Doc | Scope & Key Artifacts |
| --- | --- |
| **[01-monorepo-and-boundaries.md](./01-monorepo-and-boundaries.md)** | Monorepo layout, Hexagonal/Ports-and-Adapters dependency graph, `pnpm-workspace.yaml`, strict `oxlint` & `oxfmt` rules, TypeScript config, and full typed `cloudflare.config.ts` (`cf/config`) exporting all 8 Noun DOs, 3 v1.0 Workflows, single lean `tf-runner` Container, R2 buckets, single active `PQ_KEK_PRIV_V1` Secrets Store slot, and D1. |
| **[02-actor-state-and-crypto.md](./02-actor-state-and-crypto.md)** | Noun-per-DO actor topology & typed RPC contracts, D1 Read Replication + Bookmarks vs `OrgDO` ADR, full SQLite `STRICT` DDL for bounded D1 and every Noun DO, Option 2 `WorkspaceDO` lock/CAS/rollback/staging state machine, Hybrid-PQ-wrapped R2 Native SSE-C (`ssecKey`) + DO/D1 envelope crypto (single active `PQ_KEK_PRIV_V1` in v1.0; `KeyRotationWorkflow` deferred to v1.1 with zero schema migration), operator CLI Break-Glass recovery, and R2 time-partitioned Audit Archive. |
| **[03-tfc-api-and-webhooks.md](./03-tfc-api-and-webhooks.md)** | `/.well-known/terraform.json`, `204 /api/v2/ping`, complete `/api/v2/*` endpoint-to-actor matrix for Terraform `>1.17` & `hashicorp/tfe`, internal `/internal/tf-http-backend/v1/...` container endpoints, composable JSON:API `?include=` engine, dual `/signed/{sig}.{exp}/` HMAC router, CLI wire quirks (`STX`/`ETX`, `307` redirects), and `RepoDO`-isolated GitHub inbound webhooks with simplified UI delivery log. |
| **[04-workflows-runners-and-streaming.md](./04-workflows-runners-and-streaming.md)** | `RunnerProvider` port interface, `CloudflareContainerRunner` (`RunnerDO`, single lean `linux/amd64` `tf-runner` image resolving & SHA-256/signature verifying pinned Terraform `>1.17` on startup with optional R2 binary cache, `_tfclone_backend_override.tf.json`, `renewActivityTimeout()`, `destroy()`), `RunWorkflow` (`plan` -> `waitForEvent` -> `apply` `retries: 0` -> Run Triggers), 4-phase Force-Cancel, `DriftWorkflow` schedules & auto-pause breaker, and unified `RunDO` streaming (`terraform -json` NDJSON + ANSI) -> R2 framed byte-range archive. |
| **[05-auth-rbac-and-oidc.md](./05-auth-rbac-and-oidc.md)** | Cloudflare Access Reusable Policies & Path Bypass topology, cryptographic `Cf-Access-Jwt-Assertion` verification, `terraform login` (`login.v1`) OAuth 2.0 PKCE, 5-tier API token partitioning, 3-tier granular RBAC resolution & instant WebSocket revocation tombstones, Dual OIDC (AWS/GCP/Anthropic/OpenAI/Custom templates + Cloudflare `federatedCredential`), R2 Audit retrieval API, and STRIDE Threat Model. |
| **[06-frontend-sync-bootstrap-and-testing.md](./06-frontend-sync-bootstrap-and-testing.md)** | TanStack Start + TanStack DB collections over `OrgHubDO` Hibernated WebSockets with D1 Bookmark propagation, all 10 Wireframes mapped to routes/queries/actors, and 3-tier CI test pyramid (`workerd`/Vitest -> stock Terraform `>1.17` E2E -> upstream `go-tfe` & `terraform-provider-tfe` conformance suites). |
| **[07-bootstrap-and-terraform-module.md](./07-bootstrap-and-terraform-module.md)** | Dedicated Bootstrap & Self-Hosting Terraform Module spec: `cloudflare` provider v5 vs `cf deploy` responsibility matrix, generated inline `modules/tfclone-cloudflare` + `modules/tfclone-org` HCL design, two-token `cloudflare_account_token` strategy, full `hashicorp/tfe` support matrix (supported vs deferred vs N/A), 3-tier governance ownership model, and Phase 1–3 cutover/break-glass sequence. |

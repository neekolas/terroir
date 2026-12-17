# Engineering Architecture & Design Specification (v1.0)

> [Implementation contracts](09-implementation-contracts.md) govern v1 scope, defaults and safety checks. [Stock client behavior](../research/terraform-client-contract.md) governs the wire protocol.

*Last Updated: December 16, 2026*

This directory contains the complete technical design for **terroir v1.0** — a self-hosted, single-organization Terraform Cloud alternative built natively on Cloudflare Workers (`workerd`), SQLite-backed Durable Objects, R2, Workflows, Containers, Secrets Store, D1 (with Global Read Replication & Sessions), and Cloudflare Access.

Every design decision works backwards from the v1.0 Product Requirements ([PRD](../product/prd-1.0.md)), Core User Flows ([user-flows.md](../product/user-flows.md)), and 11 interactive UI Wireframes ([wireframes/index.html](../product/wireframes/index.html)), grounded in our research across nine reference implementations ([docs/other-implementations/](../other-implementations/README.md)) and late-2026 Cloudflare primitives ([cloudflare-primitives.md](../research/cloudflare-primitives.md)).

---

## 1. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Integrations"]
        CLI["Stock Terraform CLI (>1.17)<br/>cloud {} · terraform login · tfe provider"]
        UI["Web UI (TanStack Start + TanStack DB)<br/>Vercel/Linear UI · Virtualized Logs"]
        GHA["GitHub Actions<br/>(actions/terroir-auth & terroir-run)<br/>Inbound OIDC JWT -> tfc_ci_"]
    end

    subgraph Edge["Cloudflare Edge, Auth & Isolated Outbound OIDC"]
        ACC["Cloudflare Access SSO<br/>Web UI + /oauth/authorize<br/>(Path Bypass on /api/*, /.well-known/terraform.json, /oauth/token)"]
        API["Control Plane Worker (workerd)<br/>/.well-known/terraform.json · /api/v1/ci/* · /api/v2/* · /signed/* · /ws<br/>(Zero oidc_tokens bindings)"]
        OIDCGW["Isolated OIDC Gateway Worker (terroir-oidc-gateway)<br/>workersDev: false · No Public Routes · Private RPC env.OIDC_GATEWAY<br/>Cloudflare Managed OIDC -> AWS/GCP STS Exchange<br/>(Zero self-hosted JWKS · Raw JWT never leaves gateway)"]
    end

    subgraph BoundedGlobal["Bounded Global Control State (<50 MB)"]
        D1[("D1 (Global Read Replication)<br/>env.DB.withSession(bookmark)<br/>Users · Teams · Org Config · Token Hashes<br/>GitHub OIDC Trust Rules · Outbound OIDC Config · Directory Index")]
        SS["Cloudflare Secrets Store (65 KB / 100-secret quota)<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>Single active slot in v1.0; v1.1 rotation-ready"]
    end

    subgraph Actors["Noun-per-DO Actor Layer (7 SQLite Durable Objects in v1.0)"]
        PDO["ProjectDO (1 per Project)<br/>Project config · Project RBAC · Project VarSets"]
        WDO["WorkspaceDO (1 per Workspace)<br/>Locks · Serial/Lineage CAS · State Index<br/>FIFO Queue · Workspace Vars · Drift · Triggers"]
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
        R2U[("R2: AUDIT_BUCKET<br/>Immutable audit/YYYY/MM/DD/HH/*.jsonl.gz<br/>Daily manifests")]
    end

    CLI --> ACC --> API
    UI --> ACC
    GHA --> ACC

    API <--> D1
    API --> SS
    API <-->|"Private RPC<br/>env.OIDC_GATEWAY"| OIDCGW
    API <--> PDO & WDO & RUNDO & VSDO & HUB
    API --> WF

    WF <--> WDO & RUNDO & VSDO
    WF --> CONT
    CONT -->|"backend 'http' (tfc_exec_ token)<br/>LOCK / GET / POST / UNLOCK"| WDO
    CONT -->|"tfc_exec_ loopback cred refresh<br/>(short-lived STS creds only)"| API
    CONT -->|"terraform -json NDJSON + ANSI chunks"| RUNDO

    WDO <-->|"Zero-copy ssecKey stream"| R2S
    RUNDO -->|"Archive logs + .idx"| R2A
    WF <--> R2A
    WDO & PDO & RUNDO & API -.->|"Async audit events"| AUDIT --> R2U
    WDO & PDO & RUNDO & VSDO -.->|"Compact projections"| HUB -->|"Multiplexed WS"| UI
```

---

## 2. Locked-In Architectural Decisions (ADRs)

| # | Decision | Choice Locked In | Key Rationale |
| --- | --- | --- | --- |
| **ADR-1** | **Actor Topology** | **Noun-per-DO SQLite Actor Model — 7 DOs in v1.0** (`ProjectDO`, `WorkspaceDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`; `RepoDO` deferred post-1.0) | Isolates contention per noun (workspace locks/CAS stay single-threaded inside `WorkspaceDO`; hot log streaming stays inside `RunDO`). Pivoting CI triggers to GitHub Actions + Inbound OIDC eliminates `RepoDO` in v1.0 (deferrable post-1.0 for zero-workflow-file GitHub App triggers). |
| **ADR-2** | **Users & Org Config Storage** | **Bounded D1 (`<50 MB`) with Global Read Replication + Sessions/Bookmarks** (`env.DB.withSession(bookmark)`) | Worldwide auth/token/team and `github_oidc_trust_rules` lookups hit regional read replicas (~1–5 ms) instead of crossing oceans to a singleton `OrgDO`; `X-Terroir-D1-Bookmark` / cookie + WebSocket cursor guarantees read-your-writes sequential consistency (`first-primary` on token revocation & security writes). Full pros/cons vs `OrgDO` in [02-actor-state-and-crypto.md](./02-actor-state-and-crypto.md). |
| **ADR-3** | **Unbounded Append-Only Storage** | **R2 exclusively** for Audit Logs, completed run logs, state blobs, plan binaries, and config tarballs | Prevents D1 or any DO SQLite instance from ever approaching the 10 GB storage limit. `AuditSinkDO` batches events into immutable `audit/YYYY/MM/DD/HH/<ulid>.jsonl.gz` segments + daily manifests in R2. |
| **ADR-4** | **Container State Path & State Encryption** | **Option 2: Stock `terraform` `backend "http"` -> `WorkspaceDO` -> Raw `.tfstate` JSON in R2 with Per-Object Native R2 SSE-C (`ssecKey`) Wrapped by Hybrid PQ KEM (`X-Wing`)** | Eliminates custom chunked AEAD framing while keeping zero R2 credentials/keys in containers; each state version gets a fresh 256-bit `ssecKey` (128-bit PQ symmetric security) wrapped under our Hybrid PQ public key (`ML-KEM-768 + X25519`); keeping `pq_kek_id` on every record lets v1.1 `KeyRotationWorkflow` re-wrap 32-byte keys in SQLite without re-copying R2 blobs or migrating schemas; break-glass CLI/runbook decapsulates the `ssecKey` and uses stock `aws s3api` or stock `terraform`. |
| **ADR-5** | **Unified Hybrid Post-Quantum Encryption** | **Hybrid PQ KEM (`X-Wing`: `ML-KEM-768 + X25519` -> `AES-256-GCM`)** via native `workerd` `webcrypto_modern_algorithms` (`@noble/post-quantum` for offline CLI) | Protects all at-rest secrets (R2 SSE-C keys, DO SQLite sensitive vars, R2 audit keys) against Harvest-Now-Decrypt-Later (HNDL) attacks using a single active Secrets Store private seed slot in v1.0 (`PQ_KEK_PRIV_V1`; automated rotation deferred to v1.1 with zero schema migration via `pq_kek_id`); writers encrypt using only the public hybrid key; TLS 1.3 uses `X25519MLKEM768` in transit. Zero self-hosted OIDC RSA signing keys exist to store or rotate. |
| **ADR-6** | **Execution & Orchestration** | **Cloudflare Workflows + Single Lean Ephemeral Cloudflare Container (`containers/tf-runner`)** behind a clean `RunnerProvider` port | Eliminates the 15-min DO alarm wall and `enable_request_signal` apply aborts; `waitForEvent("run_decision")` holds approvals up to 365 days at zero concurrency cost; container resolves and SHA-256/signature-verifies the workspace's pinned `terraform_version` (`>=1.17.3`) on startup (optional R2 cache in `ARTIFACTS_BUCKET`) for zero image rebuilds or `cf deploy` on new Terraform releases; `RunnerProvider` abstraction allows plugging in external Agent Pools / K8s / ECS runners post-1.0. |
| **ADR-7** | **Auth, Inbound GitHub OIDC & Managed Outbound OIDC** | **Cloudflare Access SSO** (explicit RS256 JWT verification of `Cf-Access-Jwt-Assertion`, never `ctx.access` on Static Assets) + **Inbound GitHub Actions OIDC** (`POST /api/v1/ci/token-exchange` -> 15-min `tfc_ci_`) + **Cloudflare Managed OIDC Authority** (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`) via isolated **`terroir-oidc-gateway` Worker** | Cloudflare Access does not natively verify GitHub Actions OIDC JWTs, so our Worker verifies GitHub's RS256 JWT against GitHub's JWKS behind the machine paths in chapter 09 Bypass (with optional Access Service Token outer layer). For outbound workload identity, we eliminate self-hosted OIDC RSA keys and `/.well-known/jwks.json` entirely: `apps/oidc-gateway` (`workersDev: false`, no public routes, private RPC `env.OIDC_GATEWAY` from `terroir-control-plane`) holds static per-workspace/project + phase `oidc_tokens` bindings, exchanges Cloudflare's 5-min OIDC JWTs gateway-side with AWS/GCP STS (with `tfc_exec_` loopback credential refresh for long applies), and never leaks raw OIDC JWTs into runner containers. |
| **ADR-8** | **Frontend Reactive Sync** | **TanStack Start + TanStack DB (`@tanstack/react-db`)** over a single multiplexed Hibernated WebSocket to `OrgHubDO` + `RunDO`/R2 virtualized log console | Sub-millisecond live joins & optimistic UI with strict server-side RBAC filtering and instant revocation tombstones, keeping multi-MB ANSI/JSON logs completely out of relational sync state. |
| **ADR-9** | **Codebase Modularity & Tooling** | **`pnpm` monorepo, TypeScript end-to-end, strict `oxlint` & `oxfmt`, typed `cloudflare.config.ts`** | Six pure-TS core packages (`domain`, `crypto`, `tfe-protocol`, `rbac`, `oidc`, `runner-port`) statically forbidden by `oxlint` from importing `@cloudflare/*` or `node:*`, cleanly separated from `apps/control-plane`, isolated `apps/oidc-gateway`, and first-party `actions/terroir-auth` & `actions/terroir-run`. |
| **ADR-10** | **GitHub CI / VCS Integration** | **GitHub Actions + Inbound OIDC Token Exchange (`POST /api/v1/ci/token-exchange`) + `actions/terroir-auth` & `actions/terroir-run`** (deferring GitHub App / `RepoDO` webhooks post-1.0) | Zero GitHub App private keys, zero webhook signing secrets, zero inbound webhook surface (`RepoDO` removed from v1.0); leverages GitHub Actions' native `paths:` filtering and built-in `GITHUB_TOKEN` for Check Runs & PR summary comments while calling standard `/api/v2/*` TFC APIs (`configuration-versions`, `runs`, `plans/:id/json-output`). See [08-github-actions-and-inbound-oidc.md](./08-github-actions-and-inbound-oidc.md). |

---

## 3. Document Suite & Reading Guide

| Doc | Scope & Key Artifacts |
| --- | --- |
| **[01-monorepo-and-boundaries.md](./01-monorepo-and-boundaries.md)** | Monorepo layout (incl. `apps/oidc-gateway/`, `actions/terroir-auth/` & `actions/terroir-run/`), Hexagonal/Ports-and-Adapters dependency graph, `pnpm-workspace.yaml`, strict `oxlint` & `oxfmt` rules, TypeScript config, and full typed `cloudflare.config.ts` (`cf/config`) for `apps/control-plane` (with private `OIDC_GATEWAY` Service Binding, 7 v1.0 Noun DOs, 3 v1.0 Workflows, single lean `tf-runner` Container, R2 buckets, single active `PQ_KEK_PRIV_V1` Secrets Store slot, and D1) and `apps/oidc-gateway` (`workersDev: false`, static `oidcToken` / `federatedCredential` bindings). |
| **[02-actor-state-and-crypto.md](./02-actor-state-and-crypto.md)** | Noun-per-DO actor topology (7 DOs in v1.0; `RepoDO` deferred post-1.0) & typed RPC contracts, D1 Read Replication + Bookmarks vs `OrgDO` ADR, full SQLite `STRICT` DDL for bounded D1 (incl. `github_oidc_trust_rules`) and every Noun DO, Option 2 `WorkspaceDO` lock/CAS/rollback/staging state machine, Hybrid-PQ-wrapped R2 Native SSE-C (`ssecKey`) + DO/D1 envelope crypto (single active `PQ_KEK_PRIV_V1` in v1.0; `KeyRotationWorkflow` deferred to v1.1 with zero schema migration), operator CLI Break-Glass recovery, and R2 time-partitioned Audit Archive. |
| **[03-tfc-api-and-webhooks.md](./03-tfc-api-and-webhooks.md)** | `/.well-known/terraform.json`, `204 /api/v2/ping`, complete `/api/v2/*` endpoint-to-actor matrix for Terraform `>=1.17.3` & `hashicorp/tfe`, internal `/internal/tf-http-backend/v1/...` container endpoints, composable JSON:API `?include=` engine, dual `/signed/{sig}.{exp}/` HMAC router, CLI wire quirks (`STX`/`ETX`, `307` redirects), and GitHub Actions CI integration summary linking to Doc 08. |
| **[04-workflows-runners-and-streaming.md](./04-workflows-runners-and-streaming.md)** | `RunnerProvider` port interface, `CloudflareContainerRunner` (`RunnerDO`, single lean `linux/amd64` `tf-runner` image resolving & SHA-256/signature verifying pinned Terraform `>=1.17.3` on startup with optional R2 binary cache, `_terroir_backend_override.tf.json`, `renewActivityTimeout()`, `destroy()`), `RunWorkflow` (`plan` -> `waitForEvent` -> `apply` `retries: 0` -> Run Triggers), 4-phase Force-Cancel, `DriftWorkflow` schedules (against latest committed Configuration Version in R2 — zero GitHub creds needed) & auto-pause breaker, and unified `RunDO` streaming (`terraform -json` NDJSON + ANSI) -> R2 framed byte-range archive. |
| **[05-auth-rbac-and-oidc.md](./05-auth-rbac-and-oidc.md)** | Cloudflare Access Reusable Policies & Path Bypass topology, cryptographic `Cf-Access-Jwt-Assertion` verification, `terraform login` (`login.v1`) OAuth 2.0 PKCE, API token partitioning (including short-lived 15-min `tfc_ci_` GitHub Actions OIDC tokens), 3-tier granular RBAC resolution & instant WebSocket revocation tombstones, Inbound GitHub OIDC + Cloudflare Managed Outbound OIDC via isolated `terroir-oidc-gateway` Worker (gateway-side AWS/GCP STS token exchange, loopback credential refresh, zero raw JWTs in containers), R2 Audit retrieval API, and STRIDE Threat Model. |
| **[06-frontend-sync-bootstrap-and-testing.md](./06-frontend-sync-bootstrap-and-testing.md)** | TanStack Start + TanStack DB collections over `OrgHubDO` Hibernated WebSockets with D1 Bookmark propagation, all 10 Wireframes mapped to routes/queries/actors, and 3-tier CI test pyramid (`workerd`/Vitest -> stock Terraform `>=1.17.3` E2E -> upstream `go-tfe` & `terraform-provider-tfe` conformance suites). |
| **[07-bootstrap-and-terraform-module.md](./07-bootstrap-and-terraform-module.md)** | Dedicated Bootstrap & Self-Hosting Terraform Module spec: `cloudflare` provider v5 vs `cf deploy` responsibility matrix, generated inline `modules/terroir-cloudflare` + `modules/terroir-org` (incl. `github_oidc.tf` for `github_oidc_trust_rules`) + `modules/terroir-oidc-aws` / `modules/terroir-oidc-gcp` (direct trust of `https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>` + declarative `terroir-oidc-gateway` `oidc_tokens` bindings) HCL design, two-token `cloudflare_account_token` strategy, full `hashicorp/tfe` support matrix (supported vs deferred vs N/A), 3-tier governance ownership model, and Phase 1–3 cutover/break-glass sequence. |
| **[08-github-actions-and-inbound-oidc.md](./08-github-actions-and-inbound-oidc.md)** | Inbound GitHub Actions OIDC Token Exchange (`POST /api/v1/ci/token-exchange` behind the machine paths in chapter 09 Bypass + optional Access Service Token), Worker verification against `https://token.actions.githubusercontent.com/.well-known/jwks`, D1 `github_oidc_trust_rules` claim matching, short-lived 15-min `tfc_ci_` Bearer tokens, first-party `actions/terroir-auth` & `actions/terroir-run` (using standard `/api/v2/*` config versions, runs & JSON plan outputs + native `GITHUB_TOKEN` PR comments/Checks), and post-1.0 `RepoDO` webhook deferral notes. |

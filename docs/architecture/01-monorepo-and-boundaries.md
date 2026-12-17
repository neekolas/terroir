# 01 — Monorepo Architecture, Module Boundaries & Cloudflare Configuration

*Engineering Design Document · `terroir` v1.0*  
*Last Updated: December 16, 2026*  
*Target Runtime: Cloudflare Workers (`workerd` `>= 1.20261210`), `cf` CLI `v1.1.0`, `@cloudflare/config` `v1.2.0`, Node.js `>= 22.23`*

---

## 1. Architectural Principles & Boundary Invariants

`terroir` is a self-hosted, single-organization Terraform Cloud alternative (`tfe.v2`, `tfe.v2.1`, `tfe.v2.2`, `state.v2`, `login.v1`) built end-to-end in strict TypeScript on Cloudflare's serverless platform.

To keep domain invariants fast to test, portable across `workerd` and offline CLI tooling (e.g., break-glass R2 state recovery), and extensible to future external runner pools, the monorepo enforces four non-negotiable architectural boundaries:

1. **Pure-TypeScript Domain Core (Zero Platform Coupling):**  
   The six core packages — `packages/domain`, `packages/crypto`, `packages/tfe-protocol`, `packages/rbac`, `packages/oidc`, and `packages/runner-port` — MUST contain **zero** imports from `cloudflare:*`, `@cloudflare/*`, `cf/config`, `wrangler`, `miniflare`, or `node:*` built-ins. They rely exclusively on standard ECMAScript, Web Crypto (`globalThis.crypto.subtle`), and WHATWG Web Streams (`ReadableStream`, `TransformStream`). This rule is statically enforced by `oxlint` and fails CI on violation.
2. **Ports & Adapters at the Runtime Shell:**  
   All Cloudflare runtime bindings (D1, Durable Objects, R2, Workflows, Containers, Secrets Store, Static Assets) live exclusively inside `apps/control-plane` (and local tooling adapters in `apps/cli`), while **outbound Cloudflare Managed OIDC bindings (`oidc_tokens` / `federated_credentials`) live exclusively inside the isolated `apps/oidc-gateway` Worker** (`workersDev: false`, zero public routes, reachable only via private Workers RPC `env.OIDC_GATEWAY`). Every Durable Object and Workflow entrypoint is a thin shell translating storage/RPC calls into pure core functions.
3. **End-to-End Type Safety Across Worker, Runner Container, and Web UI:**  
   - `apps/control-plane` and `apps/runner-daemon` share `packages/runner-port` wire contracts.
   - `apps/control-plane` and `apps/web` share `packages/domain` projection DTOs and WebSocket delta schemas.
   - `cloudflare.config.ts` uses `import * as entrypoint from "./src/index.ts" with { type: "cf-worker" }` so `cf` CLI infers `Env`, `ctx.exports` Durable Object RPC stubs, and Workflow parameter types with zero hand-maintained `Env` drift.
4. **No Wrangler/cf Config Mixing & No Bun:**  
   `cf` CLI (`v1.1.0`) is the sole project configuration & deployment tool via typed `cloudflare.config.ts`. No `wrangler.toml` or `wrangler.jsonc` files exist in the repository. Local tooling requires Node.js `>= 22.23` (LTS) and `pnpm` `10.x`.

---

## 2. Monorepo Directory Layout

```text
terroir/
├── .github/
│   └── workflows/
│       ├── ci.yml                      # lint, format, typecheck, Tier 1 workerd tests, Tier 2 TF E2E
│       └── conformance.yml             # Tier 3 upstream go-tfe & terraform-provider-tfe suites
├── .oxlintrc.json                      # Strict root oxlint config + pure-package import bans
├── .oxfmtrc.json                       # Strict oxfmt formatting rules
├── package.json                        # Root workspace scripts & devDependencies
├── pnpm-workspace.yaml                 # pnpm workspace packages + centralized dependency catalog
├── tsconfig.base.json                  # Strict TS base config (strict, noUncheckedIndexedAccess, etc.)
├── tsconfig.json                       # Root TypeScript project references
│
├── packages/                           # PURE TYPESCRIPT CORE (ZERO @cloudflare/* OR node:* IMPORTS)
│   ├── domain/                         # @terroir/domain
│   │   ├── src/
│   │   │   ├── ids.ts                  # Branded ULID IDs (ws-*, prj-*, run-*, sv-*, cv-*, var-*, etc.)
│   │   │   ├── run-state-machine.ts    # TFC run/plan/apply transitions & terminal invariants
│   │   │   ├── state-validator.ts      # TF v4 state parser, serial/lineage CAS rules, Content-MD5 check
│   │   │   ├── state-diff.ts           # Server-side redacted state & plan JSON diff summarizer
│   │   │   ├── variable-precedence.ts  # Global < Project < WS-Set < WS-Var < CLI -var resolver
│   │   │   ├── run-triggers-dag.ts     # Cycle detection (Kahn/DFS) & state-delta trigger guard
│   │   │   ├── drift-rules.ts          # Healthy/drifted/errored state machine & N-failure auto-pause
│   │   │   ├── glob.ts                 # Linear-time non-RegExp path/branch matcher (ReDoS-proof)
│   │   │   ├── audit-events.ts         # Canonical immutable AuditEvent schema & action taxonomy
│   │   │   └── sync-protocol.ts        # OrgHubDO <-> TanStack DB delta frames & cursor types
│   │   └── test/                       # Pure millisecond Vitest unit tests
│   │
│   ├── crypto/                         # @terroir/crypto (WebCrypto ONLY — small-secret envelopes & hashing)
│   │   ├── src/
│   │   │   ├── keyring.ts              # Keyring port interface (resolve(keyId), activeKeyId())
│   │   │   ├── envelope.ts             # WebCrypto AES-256-GCM envelope wrap/unwrap + AAD (DO SQLite/D1 secrets)
│   │   │   ├── md5.ts                  # Pure-TS RFC 1321 MD5 (Terraform Content-MD5 & SSE-C key MD5)
│   │   │   └── hash.ts                 # SHA-256 hex/base64url helpers & timingSafeEqual
│   │   └── test/                       # Envelope tamper, AAD mismatch, & DEK re-wrap rotation tests
│   │
│   ├── tfe-protocol/                   # @terroir/tfe-protocol
│   │   ├── src/
│   │   │   ├── discovery.ts            # /.well-known/terraform.json (tfe.v2*, state.v2, login.v1)
│   │   │   ├── headers.ts              # TFP-API-Version: 2.6, X-RateLimit-*, Content-Type constants
│   │   │   ├── jsonapi.ts              # JSON:API v1.0 serializer, pagination, recursive ?include=
│   │   │   ├── errors.ts               # application/vnd.api+json error responses (never leaks inputs)
│   │   │   ├── signed-url.ts           # HMAC-SHA256 signed URL codec preserving ?offset=&limit=
│   │   │   ├── log-framing.ts          # STX (0x02) / ETX (0x03) CLI log-read-url framing codec
│   │   │   ├── pkce.ts                 # login.v1 OAuth2 S256 PKCE verifier & loopback URI validator
│   │   │   └── schemas/                # Zod/Standard-Schema request/response contracts per resource
│   │   └── test/
│   │
│   ├── rbac/                           # @terroir/rbac
│   │   ├── src/
│   │   │   ├── roles.ts                # OrgRole, ProjectPreset, granular PermissionFlag bitmask/set
│   │   │   ├── authorizer.ts           # Centralized 3-tier Authorizer (Org -> Team -> Project -> WS)
│   │   │   ├── token-scopes.ts         # User, Team, Org, and Ephemeral Run Token (plan vs apply) rules
│   │   │   └── refusal.ts              # Strict 401 vs 403 refusal policy (never 404/204 on state auth)
│   │   └── test/                       # Exhaustive RBAC & 401/403 refusal matrix tests
│   │
│   ├── oidc/                           # @terroir/oidc
│   │   ├── src/
│   │   │   ├── audience.ts             # Per-workspace+phase & per-project+phase audience/bindingKey resolver
│   │   │   ├── sts-exchange.ts         # AWS STS AssumeRoleWithWebIdentity, GCP STS+IAM & RFC 8693 codecs
│   │   │   ├── provider-templates.ts   # AWS STS, GCP WIF, Anthropic, OpenAI, Custom loopback cred templates
│   │   │   ├── access-verifier.ts      # Cf-Access-Jwt-Assertion RS256 JWKS verifier (iss/aud/exp)
│   │   │   └── github-oidc-verifier.ts # GitHub Actions RS256 OIDC JWKS verifier & trust-rule matcher
│   │   └── test/                       # Offline STS exchange & JWKS verification tests (fake getToken())
│   │
│   └── runner-port/                    # @terroir/runner-port
│       ├── src/
│       │   ├── provider.ts             # RunnerProvider port (startPhase, streamLogs, cancel, health)
│       │   ├── wire-protocol.ts        # DO <-> RunnerDaemon /execute, /cancel, NDJSON log frames
│       │   └── secret-scrubber.ts      # Streaming TransformStream redacting sensitive values in logs
│       └── test/
│
├── apps/                               # RUNTIME ADAPTERS & DEPLOYABLE APPLICATIONS
│   ├── control-plane/                  # @terroir/control-plane (Main Cloudflare Worker + DOs + Workflows)
│   │   ├── cloudflare.config.ts        # Typed cf/config declaring all DOs, Workflows, Containers, R2, D1
│   │   ├── migrations/                 # Bounded D1 SQL migrations (0001_initial.sql, ...)
│   │   ├── containers/
│   │   │   └── tf-runner/Dockerfile    # Single lean linux/amd64 runner; installs pinned TF >1.17 on startup (SHA-256 + sig verified)
│   │   ├── src/
│   │   │   ├── index.ts                # Worker fetch/scheduled entrypoint + DO & Workflow re-exports
│   │   │   ├── http/
│   │   │   │   ├── app.ts              # Hono router mounting /api/v2/*, /oauth/*, /.well-known/terraform.json, /ws/*, /internal/*
│   │   │   │   ├── middleware/
│   │   │   │   │   ├── d1-session.ts   # D1 withSession() + X-Terroir-D1-Bookmark / Cookie middleware
│   │   │   │   │   ├── auth.ts         # Cf-Access-Jwt-Assertion + Bearer SHA-256 token auth
│   │   │   │   │   ├── rbac.ts         # Authorizer wiring + defense-in-depth context propagation
│   │   │   │   │   └── audit.ts        # Async AuditSinkDO event emission helper
│   │   │   │   └── routes/             # tfe.v2, state.v2, login.v1, ci/token-exchange, internal/tf-credentials, ui-api
│   │   │   ├── actors/                 # 7 Noun-per-DO SQLite Durable Objects (v1.0; RepoDO deferred post-1.0)
│   │   │   │   ├── project-do.ts       # ProjectDO
│   │   │   │   ├── workspace-do.ts     # WorkspaceDO (locks, CAS state, FIFO queue, vars, drift)
│   │   │   │   ├── run-do.ts           # RunDO (run state machine + hot streaming logs -> R2)
│   │   │   │   ├── variable-set-do.ts  # VariableSetDO
│   │   │   │   ├── runner-do.ts        # RunnerDO (@cloudflare/containers Container subclass)
│   │   │   │   ├── org-hub-do.ts       # OrgHubDO (Hibernated WS fan-out for TanStack DB)
│   │   │   │   └── audit-sink-do.ts    # AuditSinkDO (buffered immutable R2 JSONL.gz archival)
│   │   │   ├── workflows/              # Durable Cloudflare Workflows (3 in v1.0; KeyRotationWorkflow deferred to v1.1)
│   │   │   │   ├── terraform-run.ts    # TerraformRunWorkflow
│   │   │   │   ├── drift-detection.ts  # DriftDetectionWorkflow
│   │   │   │   └── orphan-sweep.ts     # OrphanSweepWorkflow (R2 orphan & retention GC)
│   │   │   └── adapters/               # Platform bindings implementing pure core ports
│   │   │       ├── secrets-store-keyring.ts # Resolves STATE_SSE_KEY_V* and KEK_V* from Secrets Store
│   │   │       ├── r2-ssec-store.ts         # R2 native SSE-C (`ssecKey`) raw state & artifact streaming store
│   │   │       ├── signed-url-streamer.ts   # HMAC-signed /signed/* 307 redirect streamer (zero SSE-C leak)
│   │   │       └── cf-container-runner.ts   # CloudflareContainerRunner implementing RunnerProvider
│   │   └── test/                       # Tier 1 @cloudflare/vitest-pool-workers integration tests
│   │
│   ├── oidc-gateway/                   # @terroir/oidc-gateway (Isolated Outbound OIDC Gateway Worker)
│   │   ├── cloudflare.config.ts        # workersDev: false, NO public routes; static oidcToken / federatedCredential bindings
│   │   ├── src/
│   │   │   ├── index.ts                # WorkerEntrypoint RPC: mintRunCredentials() -> AWS/GCP STS & RFC 8693 exchange
│   │   │   └── sts-clients.ts          # Exchanges 5-min Cloudflare OIDC JWT -> short-lived cloud session credentials
│   │   └── test/                       # Offline Vitest unit tests injecting fake getToken()
│   │
│   ├── web/                            # @terroir/web (TanStack Start + TanStack DB + React 19 SPA)
│   │   ├── vite.config.ts              # Vite + TanStack Start + Tailwind v4 build -> static assets
│   │   └── src/
│   │       ├── sync/                   # OrgHubDO WebSocket transport + TanStack DB collections
│   │       ├── routes/                 # Projects, Workspaces, Runs, State Explorer, Drift, Settings
│   │       └── components/             # Command palette (⌘K), virtualized RunLogViewer, DiffViewer
│   │
│   ├── runner-daemon/                  # @terroir/runner-daemon (HTTP daemon inside Container microVM)
│   │   └── src/
│   │       ├── server.ts               # Loopback :8080 /execute & /cancel server (esbuild bundled)
│   │       ├── executor.ts             # Injects backend "http" (tfc_exec_) + gateway STS creds & loopback refresh URI (no raw OIDC JWT)
│   │       └── relay.ts                # Streams NDJSON logs to RunDO (zero R2 creds / zero keys in container)
│   │
│   └── cli/                            # @terroir/cli (Operator Bootstrap & Break-Glass Recovery CLI)
│       └── src/
│           ├── index.ts                # `terroir bootstrap`, `terroir recovery pull-state` (v1.1: `terroir rotate`)
│           └── r2-s3-ssec-client.ts    # Thin S3 SSE-C wrapper (or use stock `aws s3api` / TF `backend "s3"`)
│
├── actions/                            # FIRST-PARTY REUSABLE GITHUB ACTIONS (Inbound OIDC CI)
│   ├── terroir-auth/                   # Exchanges GitHub OIDC JWT -> 15-min `tfc_ci_` Bearer token
│   │   ├── action.yml
│   │   └── src/index.ts
│   └── terroir-run/                    # Uploads Config Version, runs plan/apply, posts PR comment & Check Run
│       ├── action.yml
│       └── src/index.ts
│
├── infra/
│   └── bootstrap/                      # Self-hosting Day-0 -> Day-2 Terraform configuration
│       ├── main.tf                     # Cloudflare D1 (read replication), R2, Access, Secrets Store
│       ├── org.tf                      # hashicorp/tfe Projects, Teams, RBAC, OIDC, Workspaces
│       └── backend.tf                  # Local on Day-0 -> flipped to `cloud {}` on Day-2
│
├── tests/
│   ├── e2e/                            # Tier 2 real `terraform >1.17` + Miniflare + FakeGitHub E2E
│   └── conformance/                    # Tier 3 upstream `hashicorp/go-tfe` & `terraform-provider-tfe`
│
└── docs/
    ├── architecture/                   # Engineering design docs (01..N)
    ├── product/                        # PRD, user flows, wireframes
    ├── research/                       # Platform & sync engine deep-dives
    └── other-implementations/          # Reference implementation analyses
```

---

## 3. Module Dependency Graph

Dependencies strictly flow **downward**. Pure domain packages may depend only on lower-level pure domain packages (`domain` and `crypto` sit at the foundation) and **never** on `apps/*` or Cloudflare SDKs.

```mermaid
flowchart TD
    subgraph Apps["Runtime Shells & Deployable Apps"]
        CP["apps/control-plane<br/>(Worker, 7 Noun DOs, 3 v1.0 Workflows)<br/>Zero oidc_tokens bindings"]
        OGW["apps/oidc-gateway<br/>(Isolated Worker · workersDev: false<br/>Cloudflare Managed OIDC -> STS Exchange)"]
        WEB["apps/web<br/>(TanStack Start + TanStack DB)"]
        RD["apps/runner-daemon<br/>(Container MicroVM Daemon)"]
        CLI["apps/cli<br/>(Bootstrap & Break-Glass CLI)"]
    end

    subgraph Core["Pure TypeScript Core (Zero @cloudflare/* or node:* Imports)"]
        TFE["packages/tfe-protocol<br/>(JSON:API, STX/ETX, PKCE, Signed URLs)"]
        RBAC["packages/rbac<br/>(3-Tier Authorizer, 401/403 Refusal)"]
        OIDC["packages/oidc<br/>(STS Exchange, Audience, Access & GitHub JWKS)"]
        RPORT["packages/runner-port<br/>(RunnerProvider Port, Wire NDJSON)"]
        DOM["packages/domain<br/>(State Machines, CAS, Diffs, DAG, Glob)"]
        CRY["packages/crypto<br/>(AES-256-GCM Envelopes, MD5, SHA-256)"]
    end

    subgraph Platform["Cloudflare Platform Primitives"]
        CF["workerd / D1 Read Replication / DO SQLite<br/>R2 / Workflows / Containers / Secrets Store<br/>Cloudflare Managed OIDC (oidc.cloudflare.com)"]
    end

    CP -.->|"Private RPC<br/>env.OIDC_GATEWAY"| OGW
    CP --> TFE
    CP --> RBAC
    CP --> OIDC
    CP --> RPORT
    CP --> DOM
    CP --> CRY
    CP --> CF

    OGW --> OIDC
    OGW --> DOM
    OGW --> CF

    WEB --> DOM
    WEB --> TFE

    RD --> RPORT
    RD --> CRY

    CLI --> CRY
    CLI --> DOM

    TFE --> DOM
    TFE --> CRY
    RBAC --> DOM
    OIDC --> CRY
    OIDC --> DOM
    RPORT --> DOM
```

### Allowed Dependency Matrix (Enforced by `oxlint` & `pnpm`)

| Package | Allowed Internal Workspace Deps | Allowed External / Runtime APIs | Explicitly Forbidden |
| :--- | :--- | :--- | :--- |
| `@terroir/domain` | *(none)* | ES2024 stdlib, `zod` | `cloudflare:*`, `@cloudflare/*`, `node:*`, DOM |
| `@terroir/crypto` | `@terroir/domain` | WebCrypto (`crypto.subtle`) | `cloudflare:*`, `@cloudflare/*`, `node:*` |
| `@terroir/rbac` | `@terroir/domain` | ES2024 stdlib | `cloudflare:*`, `@cloudflare/*`, `node:*` |
| `@terroir/oidc` | `@terroir/domain`, `@terroir/crypto` | WebCrypto (`crypto.subtle`) | `cloudflare:*`, `@cloudflare/*`, `node:*` |
| `@terroir/tfe-protocol` | `@terroir/domain`, `@terroir/crypto` | ES2024 stdlib, `zod`, WebCrypto | `cloudflare:*`, `@cloudflare/*`, `node:*` |
| `@terroir/runner-port` | `@terroir/domain` | Web Streams (`TransformStream`) | `cloudflare:*`, `@cloudflare/*`, `node:*` |
| `@terroir/control-plane` | All `@terroir/*` packages | `cloudflare:workers`, `@cloudflare/containers`, `cf/config`, `hono` | `wrangler` runtime imports, `apps/cli`, direct `oidc_tokens` bindings (must call `env.OIDC_GATEWAY` RPC) |
| `@terroir/oidc-gateway` | `@terroir/oidc`, `@terroir/domain` | `cloudflare:workers`, `cf/config` (`bindings.oidcToken`, `bindings.federatedCredential`) | `wrangler`, `apps/control-plane`, D1/R2/Secrets Store bindings, public HTTP routes |
| `@terroir/web` | `@terroir/domain`, `@terroir/tfe-protocol` | React 19, `@tanstack/react-db`, `@tanstack/react-start` | `cloudflare:*`, `@cloudflare/*`, `packages/crypto` secret unwrapping |
| `@terroir/runner-daemon` | `@terroir/runner-port`, `@terroir/crypto` | Node.js `>= 22` (`node:child_process`, `node:http`, `node:fs`) | `cloudflare:*`, `@cloudflare/*`, `packages/rbac` |
| `@terroir/cli` | `@terroir/crypto`, `@terroir/domain` | Node.js `>= 22`, `aws4fetch` | `cloudflare:workers`, `@cloudflare/containers` |

---

## 4. Workspace & TypeScript Configuration

### 4.1 `pnpm-workspace.yaml`

Centralizes dependency versions via pnpm catalogs so every workspace package uses identical versions of TypeScript, `oxlint`, `oxfmt`, `vitest`, and `zod`.

```yaml
# pnpm-workspace.yaml
packages:
  - "packages/*"
  - "apps/*"
  - "actions/*"
  - "tests/*"

catalog:
  # Tooling & Linting
  typescript: "^5.8.3"
  oxlint: "^1.15.0"
  oxfmt: "^0.12.0"
  vitest: "^3.2.4"
  esbuild: "^0.25.5"

  # Cloudflare Runtime & Config
  cf: "^1.1.0"
  "@cloudflare/config": "^1.2.0"
  "@cloudflare/containers": "^0.3.0"
  "@cloudflare/vite-plugin": "^1.9.0"
  "@cloudflare/vitest-pool-workers": "^0.8.5"
  "@cloudflare/workers-types": "^4.20261210.0"

  # Core Libraries
  zod: "^3.25.0"
  hono: "^4.13.23"
  aws4fetch: "^1.0.20"

  # Frontend (apps/web)
  react: "^19.1.0"
  react-dom: "^19.1.0"
  "@tanstack/react-db": "^1.0.0-rc.4"
  "@tanstack/react-start": "^1.125.0"
  "@tanstack/react-virtual": "^3.13.0"
  vite: "^6.3.5"

onlyBuiltDependencies:
  - esbuild
  - workerd
```

### 4.2 Root `package.json` Scripts & Engine Pin

```json
{
  "name": "terroir-monorepo",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@10.12.1",
  "engines": {
    "node": ">=22.23.0"
  },
  "scripts": {
    "dev": "pnpm --filter @terroir/control-plane dev",
    "build": "pnpm -r --workspace-concurrency=4 build",
    "typecheck": "tsc --build --noEmit",
    "lint": "oxlint --config .oxlintrc.json --deny-warnings",
    "format": "oxfmt --config .oxfmtrc.json --write .",
    "format:check": "oxfmt --config .oxfmtrc.json --check .",
    "test:unit": "pnpm --filter './packages/*' test",
    "test:worker": "pnpm --filter @terroir/control-plane test",
    "test:e2e": "pnpm --filter @terroir/e2e test",
    "verify": "pnpm format:check && pnpm lint && pnpm typecheck && pnpm test:unit && pnpm test:worker"
  }
}
```

### 4.3 `tsconfig.base.json`

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2024"],
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noPropertyAccessFromIndexSignature": true,
    "noFallthroughCasesInSwitch": true,
    "noEmitOnError": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "erasableSyntaxOnly": true,
    "composite": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "skipLibCheck": true
  }
}
```

*Note:* Each pure `packages/*` `tsconfig.json` extends `tsconfig.base.json` with `"types": []` (explicitly excluding `@types/node` and `@cloudflare/workers-types` from compilation, giving a **second compile-time guarantee** alongside `oxlint` that core packages never touch Node or Cloudflare globals!).

---

## 5. Strict `oxlint` & `oxfmt` Configuration

### 5.1 `.oxlintrc.json`

Enforces strict correctness, security rules, and **compile-time architectural boundary isolation** across all six pure core packages.

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": [
    "typescript",
    "unicorn",
    "oxc",
    "import",
    "promise",
    "security"
  ],
  "categories": {
    "correctness": "error",
    "suspicious": "error",
    "pedantic": "warn",
    "perf": "error",
    "security": "error"
  },
  "rules": {
    "no-console": "off",
    "no-eval": "error",
    "no-implied-eval": "error",
    "no-new-func": "error",
    "eqeqeq": ["error", "always"],
    "curly": ["error", "all"],
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/consistent-type-imports": ["error", { "prefer": "type-imports", "fixStyle": "inline-type-imports" }],
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/no-unnecessary-condition": "error",
    "import/no-cycle": "error",
    "import/no-self-import": "error",
    "import/no-duplicates": "error",
    "security/detect-non-literal-regexp": "error",
    "security/detect-unsafe-regex": "error",
    "unicorn/prefer-node-protocol": "error",
    "unicorn/no-process-exit": "error",
    "no-restricted-imports": [
      "error",
      {
        "patterns": [
          {
            "group": ["wrangler", "wrangler/*"],
            "message": "terroir uses typed cloudflare.config.ts and cf CLI — never import wrangler."
          }
        ]
      }
    ]
  },
  "overrides": [
    {
      "files": [
        "packages/domain/**/*.ts",
        "packages/crypto/**/*.ts",
        "packages/tfe-protocol/**/*.ts",
        "packages/rbac/**/*.ts",
        "packages/oidc/**/*.ts",
        "packages/runner-port/**/*.ts"
      ],
      "rules": {
        "no-restricted-imports": [
          "error",
          {
            "patterns": [
              {
                "group": ["@cloudflare/*", "cloudflare:*", "cf", "cf/*", "miniflare", "wrangler", "wrangler/*"],
                "message": "Pure core domain packages MUST have zero Cloudflare runtime or SDK imports. Define a port interface and implement the adapter in apps/control-plane."
              },
              {
                "group": ["node:*", "fs", "path", "crypto", "http", "https", "stream", "buffer", "child_process"],
                "message": "Pure core packages MUST use standard Web APIs (WebCrypto, WHATWG Streams) rather than Node.js built-ins."
              },
              {
                "group": ["@terroir/control-plane", "@terroir/oidc-gateway", "@terroir/web", "@terroir/runner-daemon", "@terroir/cli"],
                "message": "Pure core packages MUST NOT depend on application shells."
              }
            ]
          }
        ],
        "no-restricted-globals": [
          "error",
          {
            "name": "process",
            "message": "Pass configuration explicitly; do not read process.env inside pure core packages."
          },
          {
            "name": "Buffer",
            "message": "Use Uint8Array / DataView / TextEncoder instead of Node Buffer in pure core packages."
          }
        ]
      }
    },
    {
      "files": ["packages/domain/src/glob.ts", "packages/domain/src/**/*.ts"],
      "rules": {
        "no-restricted-syntax": [
          "error",
          {
            "selector": "NewExpression[callee.name='RegExp']",
            "message": "Never construct dynamic RegExp from user/VCS globs (ReDoS risk). Use linear-time packages/domain/src/glob.ts."
          }
        ]
      }
    },
    {
      "files": ["apps/web/**/*.ts", "apps/web/**/*.tsx"],
      "rules": {
        "no-restricted-imports": [
          "error",
          {
            "patterns": [
              {
                "group": ["@terroir/crypto", "@terroir/oidc", "@terroir/runner-port"],
                "message": "Browser code must never import server-side cryptography, OIDC signing, or runner control packages."
              }
            ]
          }
        ]
      }
    },
    {
      "files": ["**/*.test.ts", "tests/**/*.ts"],
      "rules": {
        "typescript/no-non-null-assertion": "off",
        "unicorn/no-process-exit": "off"
      }
    }
  ],
  "ignorePatterns": [
    "**/dist/**",
    "**/.cloudflare/**",
    "**/.output/**",
    "infra/bootstrap/.terraform/**"
  ]
}
```

### 5.2 `.oxfmtrc.json`

```json
{
  "$schema": "./node_modules/oxfmt/configuration_schema.json",
  "printWidth": 100,
  "tabWidth": 2,
  "useTabs": false,
  "semi": true,
  "singleQuote": false,
  "quoteProps": "as-needed",
  "trailingComma": "all",
  "bracketSpacing": true,
  "arrowParens": "always",
  "endOfLine": "lf",
  "experimentalSortImports": {
    "groups": [
      ["side-effect"],
      ["builtin"],
      ["external"],
      ["internal"],
      ["parent", "sibling", "index"],
      ["type"]
    ],
    "internalPattern": ["^@terroir/"],
    "newlinesBetween": true
  },
  "ignorePatterns": [
    "**/dist/**",
    "**/.cloudflare/**",
    "pnpm-lock.yaml",
    "infra/bootstrap/**"
  ]
}
```

---

## 6. Concrete `cloudflare.config.ts` (`cf/config`)

All seven v1.0 Noun Durable Objects (`RepoDO` for GitHub App inbound webhooks is deferred post-1.0), three v1.0 Cloudflare Workflows (`KeyRotationWorkflow` deferred to v1.1), single lean ephemeral Terraform Runner Container (`containers/tf-runner/Dockerfile` with `schedulingPolicy: "durable-object"`), D1 database (with Global Read Replication enabled on the D1 resource), separated R2 buckets (`STATE_BUCKET`, `ARTIFACTS_BUCKET`, and immutable `AUDIT_BUCKET`), and the single active Secrets Store Hybrid PQ root key slot (`PQ_KEK_PRIV_V1`; `pq_kek_id` column retained for zero-migration v1.1 rotation) live in `apps/control-plane/cloudflare.config.ts`.

> **Loopback Bindings via `ctx.exports`:** With `compatibilityDate: "2026-12-16"` (`>= 2025-11-17`), every class declared under `worker.exports` is automatically exposed on `ctx.exports.<ClassName>` inside the Worker, Durable Objects, and Workflows — eliminating redundant self-bindings in `env` and guaranteeing clean Preview environment isolation.

```typescript
// apps/control-plane/cloudflare.config.ts
import {
  bindings,
  defineConfig,
  defineContainer,
  exports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Single lean ephemeral Terraform runner image managed dynamically by RunnerDO.
 * `schedulingPolicy: "durable-object"` allows RunnerDO to pick the workspace-configured
 * instanceType (`standard-1` .. `standard-4`) at runtime. On startup, `runner-daemon`
 * resolves the workspace's pinned `terraform_version` (`>1.17`, e.g., `1.17.2`, `1.18.0`),
 * downloads it from HashiCorp releases (or optional R2 binary cache in `ARTIFACTS_BUCKET`),
 * and verifies SHA-256 checksums + signature before executing — eliminating image rebuilds
 * or `cf deploy` for new Terraform releases (~1–3s cold-start tradeoff, mitigated by R2 cache).
 */
const tfRunner = defineContainer({
  name: "terroir-runner",
  schedulingPolicy: "durable-object",
  observability: { enabled: true },
  dockerfile: "./containers/tf-runner/Dockerfile",
});

export default defineConfig(({ mode, isPreview }) => {
  const isProd = mode === "production" && !isPreview;
  const suffix = isProd ? "" : `-${mode ?? "dev"}`;
  const secretsStoreId = process.env.CF_SECRETS_STORE_ID ?? "local-secrets-store";
  const hostname = process.env.TERROIR_HOSTNAME ?? "tf.example.internal";

  return {
    containers: [tfRunner],

    worker: {
      name: `terroir-control-plane${suffix}`,
      entrypoint,
      compatibilityDate: "2026-12-16",
      // `webcrypto_modern_algorithms` enables native C++ ML-KEM-768/1024 & ML-DSA in `crypto.subtle`
      compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],

      domains: isProd
        ? [{ hostname, production: true, previews: false }]
        : undefined,

      // Web UI built by apps/web (TanStack Start SPA) served via Workers Static Assets.
      // IMPORTANT: Static Assets strips `ctx.access`; middleware ALWAYS verifies
      // `Cf-Access-Jwt-Assertion` cryptographically against Access JWKS.
      assets: {
        directory: "../web/dist/client",
        notFoundHandling: "single-page-application",
        runWorkerFirst: [
          "/api/*", // Covers /api/v2/* TFC API and /api/v1/ci/token-exchange (GitHub Actions OIDC)
          "/oauth/*",
          "/.well-known/*",
          "/signed/*",
          "/ws/*",
          "/internal/*",
        ],
      },

      // Production observability: explicitly enable both logs and traces;
      // redactQueryString prevents signed URL tokens/offset params from leaking to logs.
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
          invocationLogs: true,
        },
        traces: {
          enabled: true,
          headSamplingRate: isProd ? 0.1 : 1,
        },
      },

      // Local development Cloudflare Access identity fixture (unit/dev only)
      access: !isProd
        ? {
            dev: {
              aud: "local-dev-access-aud",
              identity: {
                email: "platform-admin@example.internal",
                name: "Local Platform Admin",
                sub: "dev-user-00000000-0000-0000-0000-000000000001",
                groups: ["terroir-owners", "platform-engineering"],
              },
            },
          }
        : undefined,

      /**
       * All Noun Durable Objects (100% SQLite-backed) and Cloudflare Workflows.
       * Accessed in-Worker via strongly typed `ctx.exports.<Name>`.
       */
      exports: {
        // --- 7 Noun Durable Objects (v1.0; RepoDO for GitHub App webhooks deferred post-1.0) ---
        ProjectDO: exports.durableObject({ storage: "sqlite" }),
        WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
        RunDO: exports.durableObject({ storage: "sqlite" }),
        VariableSetDO: exports.durableObject({ storage: "sqlite" }),
        RunnerDO: exports.durableObject({
          storage: "sqlite",
          container: tfRunner,
        }),
        OrgHubDO: exports.durableObject({ storage: "sqlite" }),
        AuditSinkDO: exports.durableObject({ storage: "sqlite" }),

        // --- 3 Durable Cloudflare Workflows (v1.0) ---
        // Note: `KeyRotationWorkflow` is deferred to Post-1.0 (v1.1); all schemas retain `pq_kek_id`
        // so adding automated rotation in v1.1 requires zero database schema migrations.
        TerraformRunWorkflow: exports.workflow({
          name: `terroir-run${suffix}`,
          limits: { steps: 1000 },
          concurrency: { limit: 100 },
          defaultRetention: {
            successRetention: "7 days",
            errorRetention: "14 days",
          },
        }),

        DriftDetectionWorkflow: exports.workflow({
          name: `terroir-drift${suffix}`,
          limits: { steps: 500 },
          concurrency: { limit: 50 },
          // Evaluates due workspace cron schedules every 15 minutes
          schedules: isProd ? ["*/15 * * * *"] : undefined,
          defaultRetention: {
            successRetention: "7 days",
            errorRetention: "14 days",
          },
        }),

        OrphanSweepWorkflow: exports.workflow({
          name: `terroir-orphan-sweep${suffix}`,
          limits: { steps: 1000 },
          concurrency: { limit: 1 },
          // Hourly sweep of failed-CAS R2 state orphans & expired PKCE codes
          schedules: isProd ? ["17 * * * *"] : undefined,
          defaultRetention: {
            successRetention: "7 days",
            errorRetention: "14 days",
          },
        }),
      },

      env: {
        // --- Plaintext Configuration ---
        APP_ORIGIN: bindings.text(
          isProd ? `https://${hostname}` : "http://localhost:8787",
        ),
        ORG_NAME: bindings.text(process.env.TERROIR_ORG_NAME ?? "acme"),
        ACCESS_TEAM_DOMAIN: bindings.text(
          process.env.CF_ACCESS_TEAM_DOMAIN ?? "acme.cloudflareaccess.com",
        ),
        ACCESS_AUD: bindings.text(process.env.CF_ACCESS_AUD ?? "local-dev-access-aud"),
        ACTIVE_PQ_KEK_ID: bindings.text(process.env.TERROIR_ACTIVE_PQ_KEK_ID ?? "v1"),

        // --- Bounded Org Relational DB (D1 with Global Read Replication) ---
        // Read replication (`read_replication.mode = "auto"`) is provisioned on the D1
        // database via infra/bootstrap Terraform (`cloudflare_d1_database`) or
        // `cf d1 update <db> --read-replication-mode auto` and consumed via `env.DB.withSession()`.
        DB: bindings.d1({ name: `terroir-org-db${suffix}` }),

        // --- Unbounded Object Storage (R2) ---
        // 1) Raw Terraform `.tfstate` JSON & outputs encrypted via R2 native SSE-C (`ssecKey`)
        STATE_BUCKET: bindings.r2({ name: `terroir-state${suffix}` }),
        // 2) Plan binaries, plan JSON, config tarballs, archived run logs & line indexes (SSE-C)
        ARTIFACTS_BUCKET: bindings.r2({ name: `terroir-artifacts${suffix}` }),
        // 3) Dedicated immutable bucket for time-partitioned Audit Logs (supports WORM/retention locks)
        AUDIT_BUCKET: bindings.r2({ name: `terroir-audit${suffix}` }),

        // --- Cloudflare Secrets Store: Unified Hybrid Post-Quantum Root Key Slot (X-Wing: ML-KEM-768 + X25519) ---
        // Stores only the 32-byte X-Wing master decapsulation seed (44B base64; 65 KB limit / 100-secret quota).
        // Public encapsulation keys (1,216B: pk_mlkem768 || pk_x25519) live in D1 `pq_kek_keyring` so writers
        // can wrap per-object R2 SSE-C keys and DEKs without ever reading private keys from Secrets Store!
        // v1.0 binds a single active slot (`PQ_KEK_PRIV_V1`); `PQ_KEK_PRIV_V2` & `KeyRotationWorkflow` plug in
        // cleanly in Post-1.0 (v1.1) using the existing `pq_kek_id` column with zero schema migrations.
        PQ_KEK_PRIV_V1: bindings.secretsStoreSecret({
          storeId: secretsStoreId,
          secretName: `terroir-pq-kek-priv-v1${suffix}`,
        }),

        // --- Private Service Binding to Isolated Outbound OIDC Gateway Worker ---
        // terroir-control-plane itself holds ZERO `oidc_tokens` bindings!
        // All outbound cloud STS / RFC 8693 token exchanges flow strictly over private Workers RPC.
        OIDC_GATEWAY: bindings.worker({ worker: `terroir-oidc-gateway${suffix}` }),

        // --- Worker-Scoped Secrets ---
        // Dedicated HMAC signing secret for /signed/* CLI state/config/log download & upload URLs (32B base64)
        // (Zero GitHub App private keys, zero GITHUB_WEBHOOK_SECRET, and zero self-hosted OIDC RSA signing keys in v1.0)
        SIGNED_URL_HMAC_SECRET: bindings.secret(),
      },

      triggers: [
        // Lightweight fallback cron to flush idle AuditSinkDO buffers & prune expired PKCE rows
        triggers.scheduled({ schedule: "*/5 * * * *" }),
      ],
    },
  };
});
```

### 6.1 Isolated Outbound OIDC Gateway Config (`apps/oidc-gateway/cloudflare.config.ts`)

Following Cloudflare's official Custom Provider Gateway pattern (`https://developers.cloudflare.com/workers/configuration/federated-credentials/custom-provider-gateways/`), `terroir-oidc-gateway` is deployed as a **separate, private Worker** with `workersDev: false` and **zero public routes or custom domains**. It is reachable exclusively via the private `env.OIDC_GATEWAY` Workers RPC Service Binding from `terroir-control-plane`.

- **Zero Self-Hosted Signing Keys or JWKS:** 100% of outbound OIDC cryptographic authority is provided by Cloudflare's Managed OIDC Issuer (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`, and `/federated` for built-in `federatedCredential` bindings).
- **Audience Scaling Rule:** Declare static per-workspace + phase audiences (`terroir:<org>:<project>:<workspace>:<plan|apply>`) for small-to-medium orgs, or switch to per-project + phase audiences (`terroir:<org>:<project>:<plan|apply>`) at **>40 workspaces** to stay comfortably under AWS IAM's **100 `client_id_list` audiences/provider** limit and GCP WIF's **50 `allowed_audiences`/provider** limit.
- **Declarative Sync with `bootstrap` Terraform:** `infra/bootstrap` manages these static `oidcToken` bindings alongside the matching AWS/GCP trust policies in a single unified apply (see [Doc 07](./07-bootstrap-and-terraform-module.md)).

```typescript
// apps/oidc-gateway/cloudflare.config.ts
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode, isPreview }) => {
  const isProd = mode === "production" && !isPreview;
  const suffix = isProd ? "" : `-${mode ?? "dev"}`;

  return {
    worker: {
      name: `terroir-oidc-gateway${suffix}`,
      entrypoint,
      compatibilityDate: "2026-12-16",
      // CRITICAL: Strictly private — zero public routes, zero workers.dev exposure.
      // Reachable ONLY via private Workers RPC Service Binding `env.OIDC_GATEWAY` from terroir-control-plane.
      workersDev: false,

      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: isProd ? 0.1 : 1 },
      },

      env: {
        // Static per-workspace + phase (or per-project + phase at >40 workspaces) Managed OIDC bindings.
        // Cloudflare signs each JWT with `iss = https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`,
        // `sub = worker:<GATEWAY_WORKER_ID>` (`:dev` in remote local dev), and `exp = iat + 300` (5 min).
        // `terroir-oidc-gateway` exchanges the 5-min JWT immediately with AWS/GCP STS or RFC 8693
        // and NEVER returns the raw OIDC JWT to callers or runner containers!
        OIDC_CORE_NET_PROD_PLAN: bindings.oidcToken({
          audience: "terroir:acme:core-networking:prod-us-east-1:plan",
          alg: "RS256",
          dev: { remote: true },
        }),
        OIDC_CORE_NET_PROD_APPLY: bindings.oidcToken({
          audience: "terroir:acme:core-networking:prod-us-east-1:apply",
          alg: "RS256",
          dev: { remote: true },
        }),

        // Optional built-in federatedCredential bindings (uses `/federated` issuer) for Anthropic/OpenAI/direct calls
        // FED_ANTHROPIC_OPS: bindings.federatedCredential({
        //   provider: "anthropic",
        //   organizationId: process.env.ANTHROPIC_ORG_ID!,
        //   federationRuleId: process.env.ANTHROPIC_FEDERATION_RULE_ID!,
        //   dev: { remote: true },
        // }),
      },
    },
  };
});
```

### 6.2 Worker Entrypoint Re-Export Contract (`apps/control-plane/src/index.ts`)

`cf/config` resolves every class declared in `worker.exports` directly from the ES module exports of `src/index.ts`:

```typescript
// apps/control-plane/src/index.ts
export { ProjectDO } from "./actors/project-do.ts";
export { WorkspaceDO } from "./actors/workspace-do.ts";
export { RunDO } from "./actors/run-do.ts";
export { VariableSetDO } from "./actors/variable-set-do.ts";
export { RunnerDO } from "./actors/runner-do.ts";
export { OrgHubDO } from "./actors/org-hub-do.ts";
export { AuditSinkDO } from "./actors/audit-sink-do.ts";
// Post-1.0 (optional zero-workflow-file GitHub App webhooks): export { RepoDO } from "./actors/repo-do.ts";

export { TerraformRunWorkflow } from "./workflows/terraform-run.ts";
export { DriftDetectionWorkflow } from "./workflows/drift-detection.ts";
export { OrphanSweepWorkflow } from "./workflows/orphan-sweep.ts";
// Post-1.0 (v1.1): export { KeyRotationWorkflow } from "./workflows/key-rotation.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleHttpRequest(request, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleScheduledMaintenance(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
```

### 6.3 Safe Production Deployment & Rollout Flags

In-flight Terraform applies running inside `RunnerDO` containers and streaming logs through `RunDO` MUST NOT be forcefully reset during code deployments. All production deployments execute:

```bash
cf deploy \
  --mode production \
  --durable-objects-code-update-mode deferred \
  --durable-objects-code-update-max-delay 3600 \
  --containers-rollout gradual
```

- `--durable-objects-code-update-mode deferred` allows active `WorkspaceDO`, `RunDO`, and `RunnerDO` actors up to 3,600 seconds to finish streaming active Terraform phases before switching to the new Worker isolate version.
- `--containers-rollout gradual` rolls updates to the single lean `tf-runner` container image without terminating active microVMs. (New Terraform `>1.17` releases do not require container rebuilds or `cf deploy` because `tf-runner` downloads and SHA-256/signature-verifies the workspace's pinned version on startup.)
- D1 global read replication is provisioned declaratively in `infra/bootstrap/main.tf` (`cloudflare_d1_database` with `read_replication = { mode = "auto" }`) before the Worker is deployed.

# terroir — Agent Guide

Self-hosted, single-organization Terraform Cloud alternative built natively on Cloudflare Workers (`workerd`), SQLite Durable Objects, R2, Workflows, Containers, Secrets Store, D1, and Cloudflare Access.

## Delivery

Start with [testing](docs/testing.md) and the [implementation contracts](docs/architecture/09-implementation-contracts.md). See [state machines](docs/architecture/10-state-machines.md) for transition guards and recovery, and the [client contract](docs/architecture/12-terraform-client-contract.md) before changing a wire response. Pull requests that are not drafts run `pnpm test` in GitHub Actions (`.github/workflows/test.yml`). There is no other routine CI. Hosted checks are manual and use disposable resources.

Keep `docs/` to lasting reference: the product as it exists, or future plans clearly marked as such. Leave out research notes, plans, validation records and dated snapshots. Link to code or schemas instead of copying them.

## Core Goals
- **Native TFC Compatibility:** Stock HashiCorp Terraform (start at `1.17.3` and qualify later releases separately) `cloud {}` workflows (`login`, `init`, `plan`, `apply`, `destroy`, `state *`, `output`, `force-unlock`) and official `hashicorp/tfe` provider support, verified against upstream `go-tfe`, `terraform-provider-tfe`, and real Terraform CLI E2E suites.
- **Noun-per-DO Actor Model + R2:** Core nouns are 7 SQLite Durable Objects in v1.0 (`ProjectDO`, `WorkspaceDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`; GitHub App / inbound webhook `RepoDO` is deferred post-1.0). Bounded org/identity config lives in D1 with Global Read Replication + Sessions/Bookmarks (`env.DB.withSession(bookmark)`). All unbounded/immutable data (state JSON, plans, logs, audit logs) lives in R2.
- **Security, Inbound & Managed Outbound OIDC, and Encryption:** Cloudflare Access is the sole Web UI & `terraform login` SSO IdP (verify `Cf-Access-Jwt-Assertion` cryptographically; never rely on `ctx.access` on Static Assets Workers). GitHub CI/VCS runs use **GitHub Actions + Inbound OIDC Token Exchange** (`POST /api/v1/ci/token-exchange` verified against GitHub's JWKS behind the machine paths in chapter 09 Access Bypass -> D1 `github_oidc_trust_rules` -> short-lived 15-min `tfc_ci_` Bearer tokens + first-party `actions/terroir-auth` & `actions/terroir-run`), eliminating GitHub App private keys and inbound webhooks in v1.0. Outbound cloud workload identity uses **zero self-hosted OIDC RSA signing keys or `/.well-known/jwks.json`** — instead deferring 100% of outbound OIDC cryptographic authority to **Cloudflare's Managed OIDC Issuer** (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`) via a dedicated, isolated **`terroir-oidc-gateway` Worker** (`apps/oidc-gateway/`, `workersDev: false`, no public routes, reachable solely over private Workers RPC `env.OIDC_GATEWAY`), which performs gateway-side AWS/GCP STS token exchange (solving Cloudflare's 5-min JWT limit via run-scoped loopback credential refresh while ensuring raw Cloudflare OIDC JWTs never enter runner containers). All encryption uses Hybrid Post-Quantum `X-Wing` (`ML-KEM-768 + X25519` -> `AES-256-GCM`) via `@noble/post-quantum` and Web Crypto (`packages/crypto`), wrapping per-object R2 native SSE-C (`ssecKey`) keys and DO/D1 secret DEKs. Containers run stock `terraform` with injected `backend "http"` -> `WorkspaceDO` (zero R2 creds or keys in containers) and download the workspace's pinned Terraform version on startup from a trusted repository.
- **Self-Hosted via Terraform:** Use the pinned CLI to deploy with temporary Cloudflare access. Run organization Terraform remotely from the first plan. See [agent setup](apps/docs/src/content/docs/start/agents.md).

## Engineering Guardrails
- **Stack & Tooling:** TypeScript everywhere, `pnpm`, strict `oxlint` and `oxfmt`, typed `cloudflare.config.ts` (`cf/config`).
- **Clean Boundaries:** Core packages (`packages/domain`, `packages/crypto`, `packages/tfe-protocol`, `packages/rbac`, `packages/oidc`, `packages/runner-port`) MUST NOT import `@cloudflare/*`, `cloudflare:*`, or `node:*`.
- **UI Copy Hygiene:** Never expose internal implementation terms (`TanStack`, `OrgHubDO`, `WorkspaceDO`, `D1`, `R2`, `workerd`, `KEK`, etc.) in user-facing UI text.
- **v1.0 Cutline:** Defer key rotation, GitHub App / inbound webhooks (`RepoDO`), private module/provider registries, policy/run tasks, external agent pools, OpenTofu, Anthropic, OpenAI and custom credential exchanges post-1.0.

## Documentation Map
- **Operator manual:** [Astro site](apps/docs/README.md) · `pnpm run docs` for local search and interactive examples
- **Product & UI:** [PRD v1.0](docs/product/prd-1.0.md) · [User Flows](docs/product/user-flows.md)
- **Architecture Index:** [Architecture Overview & ADRs](docs/architecture/README.md)
  - [01 Monorepo, Boundaries & `cloudflare.config.ts`](docs/architecture/01-monorepo-and-boundaries.md)
  - [02 Noun-per-DO State, D1 Bookmarks, Hybrid PQ & R2 Audit](docs/architecture/02-actor-state-and-crypto.md)
  - [03 TFC API Protocol & CI Integration](docs/architecture/03-tfc-api-and-webhooks.md)
  - [04 Workflows, Container Runners & Streaming Logs](docs/architecture/04-workflows-runners-and-streaming.md)
  - [05 Auth, Permissions, Dual OIDC & Security](docs/architecture/05-auth-rbac-and-oidc.md)
  - [06 Browser navigation, live views and verification](docs/architecture/06-frontend-sync-bootstrap-and-testing.md)
  - [07 Bootstrap, Inline Terraform Module & `hashicorp/tfe` Coverage](docs/architecture/07-bootstrap-and-terraform-module.md)
  - [08 GitHub Actions & Inbound OIDC Token Exchange](docs/architecture/08-github-actions-and-inbound-oidc.md)
  - [09 Implementation Contracts](docs/architecture/09-implementation-contracts.md)
  - [10 State Machines & Recovery](docs/architecture/10-state-machines.md)
  - [11 Versioned Releases](docs/architecture/11-versioned-releases.md)
  - [12 What the Stock Terraform Clients Send](docs/architecture/12-terraform-client-contract.md)
- **Working on the repository:** [Testing](docs/testing.md) · [Publishing a release](docs/release.md)
- **Installed Skills & Rules:** `.agents/skills/` (`cf-cli`, `cloudflare`, `durable-objects`, `workers-best-practices`, `workers-development`, `cloudflare-one`, `frameworks-on-cloudflare`, `cloudflare-app-bootstrap`, `security-audit`) and `.agents/rules/workers.md`. `security-audit` is an unmodified copy of [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) at `ff8913c` plus its license. Codex reads `.agents/skills/`; Claude Code reads the `.claude/skills/security-audit` link to the same files. When auditing this repository, give `plan-units.cjs` the options `--exclude .agents/skills` and `--no-threat-model` (or `--threat-model <file>`): otherwise it reviews the skills and takes the skill's own `THREAT-MODEL.md` guide for ours.

# 01 — Monorepo, runtime boundaries and Cloudflare configuration

One control-plane Worker serves the browser app, answers Terraform requests and coordinates runs for one organization. A second, private Worker exchanges managed OIDC tokens for short-lived cloud credentials. A container runs Terraform and its providers. This separation keeps the root encryption key and storage bindings out of user-supplied Terraform code.

See [07 for deployment ownership](07-bootstrap-and-terraform-module.md), [09 for the rules to preserve](09-implementation-contracts.md) and [10 for transitions, recovery and replay](10-state-machines.md). Use the [stock client contract](12-terraform-client-contract.md) when changing a wire response.

## Where to make a change

| Concern | Start here | Boundary |
| --- | --- | --- |
| HTTP requests | [Control-plane entrypoint](../../apps/control-plane/src/index.ts), [platform types](../../apps/control-plane/src/platform.ts) and [TFE protocol package](../../packages/tfe-protocol/) | Hono routes share handlers. Browser requests use Access and the protected `/api/internal/` paths. Stock clients use discovery and bearer endpoints. Keep authentication separate when adding a route. |
| Browser views | [Web entrypoint](../../apps/web/src/main.tsx), [API client](../../apps/web/src/api.ts) and [sync model](../../apps/web/README.md) | A React SPA reads authorized snapshots. Organization socket messages invalidate reads. Each run log has its own stream. The browser owns its response types, so check both sides of an API change. |
| Run decisions | [Run transitions](../../packages/domain/src/run.ts), [RunDO](../../apps/control-plane/src/runs/actor.ts) and [workspace admission](../../apps/control-plane/src/state/admission.ts) | The reducer checks transitions. Actors own the durable records, grants and side effects. A wakeup can repeat. A dispatch needs a live grant and a durable receipt. |
| Authorization | [Identity handlers](../../apps/control-plane/src/identity.ts), [RBAC](../../packages/rbac/src/index.ts) and [GitHub trust evaluator](../../packages/oidc/src/index.ts) | Verify the caller at the edge of the application. Evaluate policy against current grants. Keep inbound GitHub claims separate from outbound provider credentials. |
| State and artifacts | [State actor](../../apps/control-plane/src/state/actor.ts), [object storage](../../apps/control-plane/src/artifacts.ts) and [crypto](../../packages/crypto/src/index.ts) | A committed pointer establishes the head. The Worker and [offline recovery CLI](../../apps/cli/src/recovery.ts) share the envelope format. Test both readers after a format change. |
| Terraform execution | [RunnerDO](../../apps/control-plane/src/runner.ts), [phase contract](../../packages/runner-port/src/index.ts) and [daemon](../../containers/tf-runner/src/main.ts) | RunnerDO controls the container through `ctx.container`. The daemon runs [one phase](../../containers/tf-runner/src/phase.ts) against a scoped HTTP backend. The [image](../../containers/tf-runner/Dockerfile) copies the port sources directly. |
| Cloud credentials | [RPC contract](../../apps/oidc-gateway/src/protocol.ts), [gateway](../../apps/oidc-gateway/src/index.ts) and [control-plane authority](../../apps/control-plane/src/gateway.ts) | Only the gateway holds managed OIDC bindings. The runner receives provider sessions through [loopback refresh](../../containers/tf-runner/src/credentials.ts). |
| GitHub Actions | [Action sources and usage](../../actions/README.md) and [bundle builder](../../actions/shared/build.ts) | Both actions run on Node 24. Commit the generated `dist/*.mjs` entrypoints with their source changes, including the run action's post hook. |

[Workspace discovery](../../pnpm-workspace.yaml) covers `apps/*`, `packages/*`, `actions/*` and `containers/*`. The action build belongs to `@terroir-infra/actions-shared`. The container builds from the repository root without a separate pnpm package.

Keep all six core packages portable. [Oxlint](../../.oxlintrc.json) rejects `@cloudflare/*`, `cloudflare:*` and `node:*` imports in `packages/*/src/**/*.ts`. Review other dependencies, bare Node built-ins and relative imports too. Keeping platform I/O in adapters lets the Worker and CLI share cryptography and lets tests replay transitions without a running Worker.

## Local development and verification

Install with `pnpm install --frozen-lockfile`. The [root manifest](../../package.json) and [lockfile](../../pnpm-lock.yaml) pin Node, pnpm and every tool. The [control-plane](../../tools/bootstrap/deploy-config.ts) and [gateway](../../tools/bootstrap/deploy-gateway-config.ts) settings pin the Workers compatibility date.

The [bootstrap root](../../tools/bootstrap/scaffold-template.ts) pins Terraform 1.17.3, TFE 0.84.0 and REST API 2.0.1. The [container installer](../../containers/tf-runner/install.sh) accepts only Terraform 1.17.3 on Linux amd64 and verifies the signed checksums and archive. Qualify each new release, update admission and runner checks together, and rebuild the image when its installer changes.

| Command from the repository root | What it exercises |
| --- | --- |
| `pnpm dev` | Build the SPA and launch an ephemeral local installation. Use a trusted local mkcert CA and the printed owner link. See the [walkthrough](../../README.md#try-it-locally). |
| `pnpm integration node tests/cli/check.ts remote` | Start an isolated stack and run the [stock CLI harness](../../tests/cli/check.ts). The same driver accepts `login` and `local`. An integration child replaces the interactive owner link and skips the SPA build. |
| `pnpm check` | Run strict TypeScript checks for the [root](../../tsconfig.json), [web app](../../apps/web/tsconfig.json) and [Actions](../../actions/tsconfig.json). Check the documentation site. Compare generated Action bundles byte for byte with the files in the checkout. |
| `pnpm lint` and `pnpm test` | Run Oxlint and Vitest. See [Testing](../testing.md) for integration checks, upstream suites and the performance scenario. |
| `pnpm build` | Build web assets, regenerate tracked Action bundles, then run `cf build --mode test` for the gateway and control plane in order. Build the documentation site. Inspect the resulting Git diff. |

[The lane launcher](../../tools/lane.ts) reserves one loopback port, checks six adjacent ports and creates private scratch space under `.terroir/`. [The local driver](../../tools/local.ts) supplies TLS, a test Access issuer, a local runner and migrations against that lane's state. Use `APP_ORIGIN` for clients. `TERROIR_WEB_PORT` serves the test issuer and `TERROIR_GATEWAY_PORT` serves the local runner. Use one stack per checkout. Serialize interactive Terraform login because its callback ports come from discovery.

The launcher filters common environment credentials. Local providers still run directly on the host with filesystem and network access. Use trusted fixtures, synthetic state and disposable homes. See [local lanes](../../.agents/skills/verify/references/local-lanes.md) for isolation and cleanup.

## Worker configuration and generated output

Edit [deploy-config.ts](../../tools/bootstrap/deploy-config.ts) for the control plane or [deploy-gateway-config.ts](../../tools/bootstrap/deploy-gateway-config.ts) for the gateway. The [app](../../apps/control-plane/cloudflare.config.ts) [configs](../../apps/oidc-gateway/cloudflare.config.ts) and the published CLI share these typed `cf/config` declarations. The [control-plane Vite config](../../apps/control-plane/vite.config.ts) takes the [web build](../../apps/web/vite.config.ts) from `apps/web/dist/client`. Every request reaches the Worker first. The [router](../../apps/control-plane/src/index.ts) serves static assets and the SPA fallback for paths no handler claims. Check a new path against the [Access application rules](09-implementation-contracts.md#access-streams-and-protocol).

The plugin generates per-app `.cloudflare/types/index.d.ts` and build output under `.cloudflare/output/v1/`. Inspect `config.json` for build mode and the generated `worker.config.json` for bindings. Production container output also has `container.config.json`. Keep these generated files out of Git. The control plane declares its own [Env](../../apps/control-plane/src/platform.ts) and the gateway declares its own [Env](../../apps/oidc-gateway/src/index.ts). The root TypeScript check does not compare them against the generated files. Update the config, runtime type, entrypoint exports and consumers as one change.

### Control-plane bindings

| Binding | Runtime owner |
| --- | --- |
| `PROJECTS`, `WORKSPACES`, `RUNS`, `VARIABLE_SETS`, `RUNNERS`, `ORG_HUB`, `AUDIT`, `AGENT_WEBHOOKS` | Eight SQLite Durable Objects. [The entrypoint](../../apps/control-plane/src/index.ts) re-exports ProjectDO, WorkspaceDO, RunDO, VariableSetDO, RunnerDO, OrgHubDO, AuditSinkDO and AgentWebhooksDO. Use the existing address helpers for each object. |
| `RUN_WORKFLOW` | One RunWorkflow dispatches a phase by run ID, phase and receipt ID. RunDO persists approval and reconciles results by alarm. A separate [minute trigger](../../apps/control-plane/src/automation.ts) checks due schedules. |
| `DB` | D1 directory, identity and configuration. Bind the database name and UUID. Use the [schema migrations](../../apps/control-plane/migrations/). Authorization reads start at the primary even with read replication enabled. |
| `STATE_BUCKET`, `ARTIFACTS_BUCKET`, `AUDIT_BUCKET` | Separate R2 stores for state and recovery evidence, run artifacts, and audit history. `STATE_BUCKET_NAME` participates in authenticated object identity. |
| `PQ_KEK_PRIV_V1`, `SIGNED_URL_HMAC_SECRET` | Secrets Store binds the recovery seed and a distinct link signing key. Only legacy setup uses `BOOTSTRAP_TOKEN_HASH` and `BOOTSTRAP_TOKEN_EXPIRES_AT`. |
| `OIDC_GATEWAY` | Private RPC to the gateway Worker. The control plane exports `GatewayAuthority` for the return authorization check. |

Production attaches the `runner` image to RunnerDO using `schedulingPolicy: "durable-object"`. RunnerDO uses a separate address for each run and phase. The [attempt reducer](../../packages/runner-port/src/attempt.ts) records dispatch before sending the command. On a lost response, inspect that receipt. A second apply could repeat a real infrastructure change.

Development and test mode use a loopback HTTPS origin, local key material, a local runner and [encrypted R2 emulation](../../apps/control-plane/src/artifacts.ts). These modes omit the production container and gateway binding. A passing local run cannot verify native SSE-C, container scheduling, Access policy or live cloud exchanges. Those need [hosted checks](../../.agents/skills/verify/references/hosted-checks.md).

### Private gateway

[The manifest builder](../../apps/oidc-gateway/build.ts) normalizes the Terraform output selected by `TERROIR_GATEWAY_MANIFEST`. [Vite](../../apps/oidc-gateway/vite.config.ts) embeds the manifest and digest. The Worker config binds `ISSUER`, `DIGEST` and a managed `TOKEN_<index>` per audience. An empty first deployment needs no callback. With grants, `AUTHORITY` calls the control plane before and after exchange. A digest mismatch stops issuance. The gateway has no public route and returns 404 over HTTP. See [grant lifetimes and activation](../../apps/oidc-gateway/README.md).

## Deployment ownership

The [installer](../../apps/docs/src/content/docs/start/install.md) provisions storage and Access, checks the installation identity, applies D1 migrations and deploys Worker code. The control plane serves one hostname. It uses the account's `workers.dev` subdomain by default and disables that route for a custom domain. The gateway has no public route. Both Workers disable preview URLs. A change to the Terraform manifest requires a separate gateway deployment.

[Drain writers](../../apps/control-plane/MAINTENANCE.md) before changing either Worker or the image. Keep the same maintenance revision through verification. A running container can [keep its original image](https://developers.cloudflare.com/containers/configuration/scheduling-policy/) while a Worker update changes the API it needs to finish. Use the [release procedure](../../apps/docs/src/content/docs/operations/upgrade.md) with a separate deployment credential. Legacy bootstrap plan code can read the infrastructure token in state. Keep the deployment token out of that workspace.

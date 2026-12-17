# Cloudflare Platform Primitives & Best Practices for a Self-Hosted Terraform Cloud

*Technical Reference · December 2026*  
*Verified against: `cf` CLI `v1.1.0`, `@cloudflare/config` `v1.2.0`, `workerd` `v1.20261210.1`, `miniflare` `v5.20261207.0`, official Cloudflare skills, and live Cloudflare documentation.*

---

## Executive Summary

Building a self-hosted, single-organization Terraform Cloud replacement (`tfe.v2` / `state.v2` / `login.v1` compatible, remote execution with pinned Terraform `>1.17`, workspace locking, dynamic OIDC credentials, encrypted state, and real-time UI streaming) maps cleanly onto late-2026 Cloudflare platform primitives — **provided several non-obvious constraints and runtime gotchas are designed around up front**.

| Architectural Layer | Recommended Cloudflare Primitive | Key Capability / Why It Fits | Critical Gotcha to Design Around |
| :--- | :--- | :--- | :--- |
| **Project Config & CLI** | `cf` CLI (`v1.1.0`) + typed **`cloudflare.config.ts`** (`cf/config`) | Type-safe `defineConfig`, `defineContainer`, `bindings`, `exports`, `triggers`, `ctx.exports` loopback bindings, `--mode`, `--durable-objects-code-update-mode=deferred`. | **No `cloudflare.json`/`jsonc`** — `cf` uses TypeScript (`cloudflare.config.ts`). Do not mix `cf` and Wrangler configs; `cf` requires Node `>= 22.18` (no Bun); `tail` & single `secret put` still use `npx wrangler`. |
| **Control-Plane Cloud Auth** | Workers **`federatedCredential`** & **`oidcToken`** bindings (Beta) | Zero-secret outbound auth from Workers to AWS, GCP, Anthropic, OpenAI (`.fetch()`), or raw Worker OIDC JWTs (`getToken()`). | Subject is static per Worker (`worker:<script tag>`), **cannot** express dynamic per-workspace/per-run-phase TFC claims. **Must** still build our own TFC OIDC issuer for `TFC_WORKLOAD_IDENTITY_TOKEN`. |
| **Terraform Run Orchestration** | **Cloudflare Workflows** (`WorkflowEntrypoint`, `step.waitForEvent`) | Unlimited step wall-time, durable `waitForEvent` (1s–365d, excluded from concurrency caps), native `schedules` for drift runs, `NonRetryableError`. | Step results & event payloads capped at **1 MiB**; event `type` rejects dots (`.`); `terminate()` does **not** run `finally` blocks; instance history expires (7d default Paid). |
| **Terraform Execution** | **Cloudflare Containers** (`@cloudflare/containers`, `schedulingPolicy: "durable-object"`) | MicroVM isolation, scale-to-zero (10 ms billing), up to `standard-4` (4 vCPU / 12 GiB / 20 GB), **multi-image per DO** (`ctx.container.images.<ver>`) for pinned Terraform versions. | Images must be **`linux/amd64`**; `containerFetch()` does **not** support WebSockets (use `getTcpPort().fetch()`); must call `renewActivityTimeout()` during long applies; ephemeral disk wipes on sleep. |
| **Root Key / Secrets** | **Cloudflare Secrets Store** (`bindings.secretsStoreSecret`) + WebCrypto AES-256-GCM | Account-level shared secrets with runtime `.get()` & no-redeploy updates; ideal for 256-bit **KEKs** & R2 SSE-C keys. | **65,536-byte (65 KB) max secret size**, **1 store / 100 secrets per account** (Beta). Per-workspace Terraform secrets would exhaust the 100-secret quota immediately, so keep only KEKs/SSE-C keys (and optionally OIDC keys) in Secrets Store! |
| **Human & CLI Auth** | **Cloudflare Access** (`Cf-Access-Jwt-Assertion` / `ctx.access`) + `login.v1` PKCE | Edge IdP SSO for Web UI & `/oauth/authorize`, mapped to granular D1 RBAC; `Bypass` policy on `/api/v2/*` & `/oauth/token` so Terraform CLI Bearer tokens work seamlessly. | **`ctx.access` is `undefined`** on Workers using **Static Assets** (the internal asset router strips it) and across Service Bindings — always validate `Cf-Access-Jwt-Assertion` against JWKS! |
| **Data & Coordination** | **D1** (org catalog/RBAC) + **DO SQLite** (per-workspace locks/queues/WS) + **R2** (encrypted blobs/logs) | D1 `withSession()` read replication for org queries; single-threaded DO SQLite (10 GB/DO) + WebSocket Hibernation; R2 (5 TiB, zero egress, conditional `onlyIf`). | D1 max **10 GB/DB**; DO SQLite max **8 MB/row**; R2 binding cannot natively mint presigned URLs (requires `aws4fetch`/AWS SDK v3 with `nodejs_compat`). |

---

## 1. Cloudflare Config Files & `cf` CLI

### 1.1 `cloudflare.config.ts` vs. Wrangler Config

The official Cloudflare CLI (`cf`, currently `v1.1.0` beta, providing both `cf` and `cloudflare` binaries) **replaces `wrangler.toml` / `wrangler.jsonc`** for new projects with a strongly typed TypeScript configuration file: **`cloudflare.config.ts`** (not `cloudflare.json` or `cloudflare.jsonc`).

* **Source package:** Imports `defineConfig`, `defineWorker`, `defineContainer`, `bindings`, `exports`, `triggers`, and type helpers (`InferEnv`, `InferDurableNamespaces`, `UnwrapConfig`) from `"cf/config"` (backed by `@cloudflare/config` `v1.2.0`).
* **Static type inference via import attributes:** Importing the Worker module with `with { type: "cf-worker" }` allows TypeScript and `cf` to infer `Env`, Durable Object stubs, Workflow payload types, and RPC entrypoints directly without hand-maintaining `Env` interfaces or duplicating Wrangler config.
* **Separation of concerns:** Bundler settings (aliases, JSX, Vite plugins) live in `vite.config.ts`, keeping `cloudflare.config.ts` strictly for Workers, Containers, bindings, exports, triggers, and deployment settings.
* **Dynamic environments via `--mode`:** Instead of Wrangler's `[env.<name>]` blocks, `defineConfig()` accepts a callback `({ mode, isPreview }) => ({ ... })`. Pass `--mode staging` to `cf dev` or `cf deploy`. Entries in `worker.env` set to `false | null | undefined` are omitted cleanly (and `InferEnv` types conditionally omitted bindings as optional).
* **`ctx.exports` loopback bindings (compatibility date `>= 2025-11-17`):** Any `DurableObject`, `WorkflowEntrypoint`, or `WorkerEntrypoint` declared in `worker.exports` is automatically exposed on `ctx.exports.<ClassName>` inside the same Worker — eliminating redundant self-referential `env` bindings and improving Preview isolation. Cross-Worker bindings still use `bindings.durableObject(...)` / `bindings.workflow(...)` / `bindings.worker(...)`.

### 1.2 Complete `cloudflare.config.ts` Reference for `terroir`

Verified directly against `@cloudflare/config@1.2.0` (`dist/public-CnunlaSu.d.mts`):

```typescript
// cloudflare.config.ts
import {
  bindings,
  defineConfig,
  defineContainer,
  exports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Multi-image Terraform runner container managed dynamically by RunnerDO
const tfRunner = defineContainer({
  name: "terroir-runner",
  schedulingPolicy: "durable-object",
  observability: { enabled: true },
  images: {
    "tf-1.17": { dockerfile: "./containers/tf-1.17/Dockerfile" },
    "tf-1.18": { dockerfile: "./containers/tf-1.18/Dockerfile" },
  },
});

export default defineConfig(({ mode, isPreview }) => {
  const isProd = mode === "production" && !isPreview;
  const suffix = isProd ? "" : `-${mode ?? "dev"}`;

  return {
    // accountId: optional; CLOUDFLARE_ACCOUNT_ID env var takes precedence
    containers: [tfRunner],
    worker: {
      name: `terroir-control-plane${suffix}`,
      entrypoint,
      compatibilityDate: "2026-12-16",
      compatibilityFlags: ["nodejs_compat"],
      domains: isProd
        ? [{ hostname: "tf.example.com", production: true, previews: false }]
        : undefined,

      // Static Assets for the SPA UI (see Access gotcha in Section 6!)
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: [
          "/api/*",
          "/oauth/*",
          "/.well-known/*",
          "/webhooks/*",
          "/ws/*",
        ],
      },

      // Production observability (MUST enable both logs AND traces explicitly)
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: isProd ? 0.1 : 1 },
      },

      // Local dev mock for Cloudflare Access (non-Static-Assets / unit dev)
      access: {
        dev: {
          aud: "local-dev-aud-tag",
          identity: {
            email: "dev@example.com",
            name: "Local Engineer",
            sub: "local-user-uuid",
            groups: ["platform-admins"],
          },
        },
      },

      // Exported platform classes -> accessed in-Worker via ctx.exports.<Name>
      exports: {
        WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
        RunLogDO: exports.durableObject({ storage: "sqlite" }),
        RunnerDO: exports.durableObject({
          storage: "sqlite",
          container: tfRunner,
        }),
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
          // Native cron schedules directly on Workflow exports!
          schedules: isProd ? ["0 */6 * * *"] : undefined,
        }),
      },

      env: {
        APP_ORIGIN: bindings.text(
          isProd ? "https://tf.example.com" : "http://localhost:8787"
        ),
        DB: bindings.d1({ name: `terroir-db${suffix}` }),
        ARTIFACTS_BUCKET: bindings.r2({ name: `terroir-artifacts${suffix}` }),

        // Secrets Store KEK slots for envelope encryption (256-bit keys, 44B base64)
        KEK_V1: bindings.secretsStoreSecret({
          storeId: process.env.CF_SECRETS_STORE_ID ?? "local-store",
          secretName: "terroir-kek-v1",
        }),
        KEK_V2: bindings.secretsStoreSecret({
          storeId: process.env.CF_SECRETS_STORE_ID ?? "local-store",
          secretName: "terroir-kek-v2",
        }),

        // Optional Worker-level secrets (e.g., GitHub App webhook secret)
        GITHUB_WEBHOOK_SECRET: bindings.secret(),

        // Optional control-plane federated credential (e.g., AI plan summaries or external KMS)
        // ANTHROPIC: bindings.federatedCredential({
        //   provider: "anthropic",
        //   organizationId: "...",
        //   federationRuleId: "fdrl_...",
        //   dev: { remote: true },
        // }),
      },

      triggers: [
        // Custom domains handle HTTP routing; scheduled triggers available if needed
        triggers.scheduled({ schedule: "*/15 * * * *" }),
      ],
    },
  };
});
```

### 1.3 `cf` CLI Auth, Local Dev (`workerd`), and Deployment Commands

| Operation | Command / Mechanism | Notes & Gotchas |
| :--- | :--- | :--- |
| **Install & Node req** | `npm install --global cf` | Requires **Node.js `>= 22.18`** (`cf@1.1.0` engines: `^22.23 \|\| ^24.22 \|\| ^26.12`). **Bun is not supported.** |
| **Interactive Auth** | `cf auth login` (`--no-browser` over SSH/container) | Prints one-time code + URL. `cf` maintains its **own credentials** and does **not** reuse a Wrangler login. Check with `cf auth whoami`. |
| **CI / Unattended Auth** | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | Env var overrides stored profiles automatically. |
| **Command Discovery** | `cf cli search "<task>"`, `cf schema <cmd>`, `cf docs search "<q>"` | Results emit clean JSON to `stdout`, status/errors to `stderr`. |
| **Local Dev (`workerd`)** | `cf dev --mode development` | Runs framework dev server (e.g. Vite + `@cloudflare/vite-plugin`) or falls back to local `workerd` (`miniflare@5`). Local state persists in `.cloudflare/state` (override via `--persist-to`). Auto-generates `.cloudflare/types/index.d.ts`. |
| **Dry-run & Deploy** | `cf deploy --dry-run` / `cf deploy --mode production` | `--dry-run` needs **no credentials**. `--provision` (default `true`) auto-provisions declared resources. Upload Worker secrets atomically with `--secrets-file <path>` (JSON or `.env`). |
| **Deployment safety** | [Drain writers before deploying](../../apps/control-plane/MAINTENANCE.md) | [Deferred Durable Object updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) are best effort. The default delay is up to five minutes. Even the 24-hour maximum cannot guarantee completion. |
| **Missing `cf` Commands** | `npx wrangler tail <WORKER_NAME>` / `npx wrangler secret put <KEY> --name <WORKER_NAME>` | Wrangler ignores `cloudflare.config.ts`, so always pass `--name`. Never add a `wrangler.jsonc` to a `cf` project. |
| **Non-interactive Deletes** | `cf <resource> delete ... --force` | Without `--force`, non-interactive delete commands print `Aborted.` to `stderr` and **exit `0`**! Always verify exit semantics and inspect `--force` (some APIs overload `--force` for cascading deletes). |

**Docs:**
* [Typed `cloudflare.config.ts`](https://developers.cloudflare.com/cf/projects/cloudflare-config/)
* [`cf` CLI Getting Started & CI](https://developers.cloudflare.com/cf/get-started/), [CI & API Tokens](https://developers.cloudflare.com/cf/ci/)
* [Wrangler-to-`cf` Reference](https://developers.cloudflare.com/cf/wrangler/reference/)
* [`ctx.exports` & Compatibility Dates](https://developers.cloudflare.com/workers/configuration/compatibility-dates/)

---

## 2. Workers Federated Credentials & OIDC Tokens vs. TFC Workload Identity

Late-2026 Cloudflare Workers introduces **two distinct workload-identity bindings** (Beta) in `@cloudflare/config@1.2.0` / `workerd@1.20261210.1`: **`oidcToken`** and **`federatedCredential`**. Understanding how they work — and why they **complement rather than replace** our self-hosted TFC OIDC issuer — is critical to our security architecture.

### 2.1 Primitive A: Workers `oidcToken` Binding (`bindings.oidcToken`)

Issues short-lived, Cloudflare-signed OIDC JWTs representing the **Worker's own platform identity** for any custom audience.

* **`cloudflare.config.ts`:**
  ```typescript
  env: {
    CUSTOM_OIDC: bindings.oidcToken({
      audience: "https://kms-proxy.internal.example.com", // 1-2048 printable ASCII, no whitespace
      alg: "RS256", // default: "ES256"; use "RS256" for RS256-only verifiers (e.g., AWS IAM OIDC)
      dev: { remote: true }, // required in local dev; no local signer exists
    }),
  }
  ```
* **Wrangler equivalent (`@nonInheritable` across envs):** `oidc_tokens: [{ binding, audience, alg?, remote? }]`.
* **Runtime API (`OidcTokenBinding`):**
  ```typescript
  const jwt: string = await env.CUSTOM_OIDC.getToken();
  ```
* **Subject (`sub`) & Dev Semantics:**
  * Production Worker subject identifies the script (`worker:<script tag>`).
  * Remote local dev sessions (`dev: { remote: true }`) sign real tokens with subject **`worker:<script tag>:dev`**, which a production trust policy matching `worker:<script tag>` strictly rejects.
  * Calling `getToken()` locally without `remote: true` (against an already-deployed Worker) **fails**.

### 2.2 Primitive B: Workers `federatedCredential` Binding (`bindings.federatedCredential`)

A higher-level proxy binding where Cloudflare's runtime exchanges the Worker's OIDC token for short-lived provider credentials **outside the isolate** and signs/authenticates outbound `.fetch(request)` calls — **the Worker code never sees or holds the raw cloud credentials**.

* **Supported Providers & Exact Config Options (verified in `@cloudflare/config@1.2.0`):**

| Provider | Runtime Type | Required / Optional Config Fields | Mechanics |
| :--- | :--- | :--- | :--- |
| **`aws`** | `AwsCredentialBinding` | `roleArn`, `region`, `audience?` | Exchanges Worker OIDC token via AWS STS `AssumeRoleWithWebIdentity` in `region`, signs outbound `fetch()` requests with AWS SigV4. |
| **`gcp`** | `GcpCredentialBinding` | `workloadIdentityProvider`, plus one of:<br>1) `serviceAccount?`, `scopes?` (default `cloud-platform`)<br>2) `serviceAccount`, `scopes`, `subject` (Workspace domain-wide delegation)<br>3) `serviceAccount`, `targetUrl` (private Cloud Run ID token; locked to `targetUrl`) | Exchanges via GCP STS / Workload Identity Pool; attaches Bearer access token or Cloud Run ID token. |
| **`anthropic`** | `AnthropicCredentialBinding` | `organizationId` (UUID), `federationRuleId` (`fdrl_…`), `serviceAccountId?` (`svac_…`), `workspaceId?` (`wrkspc_…`) | RFC 7523 JWT bearer federation; eliminates static `sk-ant-` keys. |
| **`openai`** | `OpenAiCredentialBinding` | `identityProviderId`, `serviceAccountId` | Workload identity token exchange; eliminates static `sk-` keys. |

* **Example (`cloudflare.config.ts`):**
  ```typescript
  env: {
    KMS_AWS: bindings.federatedCredential({
      provider: "aws",
      roleArn: "arn:aws:iam::123456789012:role/terroir-control-plane-kms",
      region: "us-east-1",
      dev: { remote: true },
    }),
  }
  // Usage: const res = await env.KMS_AWS.fetch("https://kms.us-east-1.amazonaws.com/", { ... });
  ```

### 2.3 Why Cloudflare's OIDC Bindings Do NOT Replace `TFC_WORKLOAD_IDENTITY_TOKEN` (And How They Complement Each Other)

| Dimension | Cloudflare Workers `oidcToken` / `federatedCredential` | Self-Hosted TFC Workload Identity Issuer (`tf.example.com`) |
| :--- | :--- | :--- |
| **Who is being identified?** | Our **Control-Plane Worker** (`sub: worker:<script tag>`). | A **specific Terraform Run, Workspace, Project, & Phase** running inside an ephemeral Runner Container. |
| **Granularity of `sub` claim** | Fixed per Worker script. Cannot vary per workspace or run phase. | Dynamic per run phase: `organization:<org>:project:<proj>:workspace:<ws>:run_phase:<plan\|apply>`. |
| **Custom TFC claims** | None. | Full HCP Terraform parity: `terraform_organization_name`, `terraform_organization_id`, `terraform_project_name`, `terraform_project_id`, `terraform_workspace_name`, `terraform_workspace_id`, `terraform_run_id`, `terraform_run_phase`, `terraform_full_workspace`. |
| **Blast-radius isolation** | If reused for Terraform runs, every workspace would share one IAM role — violating least privilege (`dev` could assume `prod` roles, `plan` could assume `apply` write roles). | Cloud trust policies (AWS IAM, GCP WIF, Azure AD, Vault, Cloudflare API) lock each role strictly to a workspace and distinguish read-only `plan` roles from write `apply` roles! |
| **Credential exposure to Terraform CLI** | `federatedCredential` only proxies Worker `.fetch()` — cannot inject AWS STS / GCP tokens into `terraform` provider binaries inside a Container. | Injects short-lived `RS256` JWT as `TFC_WORKLOAD_IDENTITY_TOKEN` (and `TFC_WORKLOAD_IDENTITY_TOKEN_<TAG>`) + writes file paths (`TFC_AWS_RUN_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`, etc.) consumed natively by Terraform AWS/GCP/Azure/Vault providers. |

**Recommended Dual-Layer Architecture:**
1. **For Terraform Runs (Mandatory):** Implement a standards-compliant OIDC Issuer directly in our control-plane Worker:
   * Public `GET /.well-known/openid-configuration` (returns `issuer: "https://tf.example.com"`, `jwks_uri: "https://tf.example.com/.well-known/jwks.json"`, `id_token_signing_alg_values_supported: ["RS256"]`, `response_types_supported: ["id_token"]`, `subject_types_supported: ["public"]`).
   * Public `GET /.well-known/jwks.json` (serves active + grace-period RSA public keys with `kid`, `use: "sig"`, `alg: "RS256"`, cached at edge with short `Cache-Control: public, max-age=300`).
   * Mint short-lived JWTs (`exp` = run timeout, e.g., 60 min; `jti` = UUID; `aud` = workspace-configured `TFC_AWS_WORKLOAD_IDENTITY_AUDIENCE` / `aws.workload.identity` / custom tags) using WebCrypto `crypto.subtle.sign("RSASSA-PKCS1-v1_5", ...)` right before dispatching `plan` and again with `run_phase: "apply"` right before dispatching `apply`.
2. **For Control-Plane Integrations (Optional & High-Value):** Use Cloudflare's `federatedCredential` bindings for **control-plane-only** outbound APIs:
   * `provider: "aws"` / `"gcp"` if you optionally back envelope encryption with AWS KMS or GCP Cloud KMS instead of local Secrets Store KEKs.
   * `provider: "anthropic"` / `"openai"` if adding optional AI-assisted plan diff risk summaries without storing static LLM API keys.

**Docs:**
* [Cloudflare Workers Federated Credentials](https://developers.cloudflare.com/workers/configuration/federated-credentials/)
* [HCP Terraform Dynamic Provider Credentials OIDC Claims](https://developer.hashicorp.com/terraform/cloud-docs/workspaces/dynamic-provider-credentials/workload-identity-tokens)

---

## 3. Cloudflare Workflows (Durable Run Orchestration)

Cloudflare Workflows provide durable, replay-safe, step-based execution built on top of `workerd`. They are an ideal fit for the long-lived, human-in-the-loop Terraform Run state machine (`pending → planning → planned → awaiting_confirmation → applying → applied / discarded / errored`) and scheduled drift detection.

### 3.1 Verified Limits & Configuration (`2026`)

| Limit / Property | Workers Free | Workers Paid | Implications for `terroir` |
| :--- | :--- | :--- | :--- |
| **Max steps per instance** | 1,024 | 10,000 default (configurable up to **25,000** via `limits.steps`) | A Terraform run uses ~8–15 steps — huge headroom. Note: `step.sleep` / `step.sleepUntil` do **not** count toward step limits. |
| **Wall-clock time per `step.do`** | Unlimited | Unlimited | A single `step.do("execute-apply", ...)` can wait on a 45-minute Terraform apply in a Container without timing out on wall time. |
| **Active CPU time per step** | Workers CPU limit | 30s default (up to **5 min** via `limits.cpuMs`) | Offload heavy CPU (Terraform, JSON plan parsing) to the Container; Workflow steps only coordinate I/O. |
| **Max step return / event payload** | **1 MiB** | **1 MiB** | **Never return plan files or logs from `step.do`!** Write plan artifacts & logs to R2 and return only compact metadata (`{ r2Key, sha256, add, change, destroy }`). |
| **Persisted state per instance** | 100 MB | **1 GB** | Plenty for run metadata; still keep blobs in R2. |
| **Concurrent active instances** | 100 / account | **50,000 / account** (per-workflow `concurrency.limit` optional) | **Waiting instances (`waitForEvent`, `sleep`, retry backoff) do NOT count toward concurrency limits!** Thousands of runs waiting for PR/human approval consume zero concurrency slots. |
| **`step.waitForEvent` timeout** | 1s – 365 days | **1s – 365 days** (default **24 hours**) | Set explicit `timeout: "7 days"` (or workspace policy) for human confirmation gates. Timeout throws an error that can be caught to transition run to `discarded`/`canceled`. |
| **`waitForEvent` `type` syntax** | Max 100 chars | `[a-zA-Z0-9_-]` only | **GOTCHA:** Dots (`.`) are **forbidden** and throw `workflow.invalid_event_type`! Use `"run_approval"` or `"runner_completed"`, **not** `"run.approval"`. |
| **Event buffering** | Buffered | Buffered once instance exists | Calling `instance.sendEvent(...)` *before* the Workflow reaches `step.waitForEvent()` is **safely buffered** and delivered immediately when the step runs. |
| **Instance retention** | 3 days | **7 days** default (customizable via `defaultRetention` or `create({ retention })`) | Workflow state is ephemeral past retention — always persist authoritative run records & audit trails to D1 + R2! |
| **Max step retries** | Up to 10,000 | Up to 10,000 | Use explicit `retries: { limit: 0 }` on non-idempotent steps like `terraform apply`! |

### 3.2 Terraform Run Lifecycle Pattern (`WorkflowEntrypoint`)

```typescript
import {
  WorkflowEntrypoint,
  WorkflowEvent,
  WorkflowStep,
  NonRetryableError,
} from "cloudflare:workers";

export type RunWorkflowParams = {
  runId: string;
  workspaceId: string;
  configurationVersionId: string;
  isSpeculative: boolean;
  isDestroy: boolean;
  autoApply: boolean;
  terraformVersion: string;
  triggerSource: "cli" | "vcs" | "ui" | "drift";
};

export type ApprovalEvent = {
  action: "confirm" | "discard" | "cancel";
  actorId: string;
  comment?: string;
};

export class TerraformRunWorkflow extends WorkflowEntrypoint<Env, RunWorkflowParams> {
  async run(event: WorkflowEvent<RunWorkflowParams>, step: WorkflowStep) {
    const p = event.payload;
    const workspaceStub = this.ctx.exports.WorkspaceDO.getByName(p.workspaceId);

    // 1. Wait for workspace queue turn (non-speculative runs serialize in WorkspaceDO)
    if (!p.isSpeculative) {
      const acquired = await step.do("enqueue-workspace-run", async () => {
        return workspaceStub.enqueueOrAcquireRun(p.runId);
      });
      if (!acquired.granted) {
        // WorkspaceDO calls instance.sendEvent({ type: "queue_turn_granted", ... }) when prior run ends
        const turn = await step.waitForEvent<{ action: "start" | "cancel" }>(
          "wait-for-queue-turn",
          { type: "queue_turn_granted", timeout: "24 hours" }
        );
        if (turn.payload.action === "cancel") {
          await this.finalizeRun(step, workspaceStub, p.runId, "canceled");
          return;
        }
      }
    }

    try {
      // 2. Plan phase (safe to retry ONLY on transient infra boot error, not TF exit != 0)
      const planResult = await step.do(
        "execute-terraform-plan",
        {
          retries: { limit: 1, delay: "5 seconds", backoff: "exponential" },
          timeout: "60 minutes",
        },
        async () => {
          const runnerStub = this.ctx.exports.RunnerDO.getByName(`plan-${p.runId}`);
          // RunnerDO fetches decrypted vars, mints plan-phase OIDC JWT, streams logs -> RunLogDO -> R2
          return runnerStub.executePhase({
            runId: p.runId,
            workspaceId: p.workspaceId,
            phase: "plan",
            terraformVersion: p.terraformVersion,
            configurationVersionId: p.configurationVersionId,
            isDestroy: p.isDestroy,
          });
        }
      );

      // 3. Report GitHub commit status / PR comment & persist plan summary to D1
      await step.do("publish-plan-status", async () => {
        await workspaceStub.recordPlanCompleted(p.runId, planResult);
      });

      if (p.isSpeculative || !planResult.hasChanges) {
        await this.finalizeRun(step, workspaceStub, p.runId, "planned_and_finished");
        return;
      }

      // 4. Human approval gate (unless auto-apply is enabled)
      if (!p.autoApply) {
        await step.do("mark-awaiting-confirmation", async () => {
          await workspaceStub.setRunStatus(p.runId, "planned");
        });

        let decision: ApprovalEvent;
        try {
          const evt = await step.waitForEvent<ApprovalEvent>(
            "wait-for-human-approval",
            { type: "run_approval", timeout: "7 days" }
          );
          decision = evt.payload;
        } catch {
          // waitForEvent timed out -> auto-discard stale plan
          await this.finalizeRun(step, workspaceStub, p.runId, "discarded");
          return;
        }

        if (decision.action !== "confirm") {
          const finalStatus = decision.action === "discard" ? "discarded" : "canceled";
          await this.finalizeRun(step, workspaceStub, p.runId, finalStatus);
          return;
        }
      }

      // 5. Apply phase — NEVER auto-retry terraform apply! (limit: 0)
      const applyResult = await step.do(
        "execute-terraform-apply",
        {
          retries: { limit: 0 },
          timeout: "120 minutes",
        },
        async () => {
          const runnerStub = this.ctx.exports.RunnerDO.getByName(`apply-${p.runId}`);
          const res = await runnerStub.executePhase({
            runId: p.runId,
            workspaceId: p.workspaceId,
            phase: "apply",
            terraformVersion: p.terraformVersion,
            planArtifactKey: planResult.planArtifactKey,
          });
          if (!res.succeeded) {
            throw new NonRetryableError(`Terraform apply failed: exit ${res.exitCode}`);
          }
          return res;
        }
      );

      await this.finalizeRun(step, workspaceStub, p.runId, "applied", applyResult);
    } catch (err) {
      await this.finalizeRun(step, workspaceStub, p.runId, "errored", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async finalizeRun(
    step: WorkflowStep,
    workspaceStub: DurableObjectStub<WorkspaceDO>,
    runId: string,
    status: string,
    details?: Record<string, unknown>
  ) {
    await step.do(`finalize-run-${status}`, async () => {
      // Releases lock, advances FIFO queue (waking next queued Workflow via sendEvent), syncs D1
      await workspaceStub.finalizeRun(runId, status, details);
    });
  }
}
```

### 3.3 Critical Workflow Rules & Cancellation Gotchas

1. **Never rely on `instance.terminate()` for cleanup:** Calling `terminate()` kills the Workflow immediately **without** executing `catch` or `finally` blocks.
   * **Graceful Cancel / Discard (while waiting):** Send `instance.sendEvent({ type: "run_approval", payload: { action: "cancel", ... } })` so the Workflow runs `finalizeRun` cleanly.
   * **Force-Cancel (while `plan`/`apply` container is actively executing):** The API handler must explicitly perform a 3-step sequence: (a) call `runnerStub.cancelAndDestroy()` (`SIGINT` grace -> `destroy()` `SIGKILL`), (b) call `instance.terminate()`, and (c) call `workspaceStub.finalizeRun(runId, "force_canceled")` to release the workspace lock and advance the queue.
2. **Never retry `terraform apply` automatically:** Set `retries: { limit: 0 }` on `execute-terraform-apply` and throw `NonRetryableError` on non-zero Terraform exits. Retrying a partially applied infrastructure run risks state/cloud divergence.
3. **Deterministic step names & no side effects outside `step.do`:** Workflows replay `run()` from the beginning on every wake/resume, returning memoized outputs for completed steps. Keep all D1/DO/R2/HTTP calls inside `step.do()` and keep step names deterministic.
4. **Scheduled drift detection:** Declare `schedules: ["0 */6 * * *"]` directly on `exports.workflow(...)` (new in `@cloudflare/config@1.2.0`), or trigger per-workspace drift runs from a Worker `scheduled()` handler that fans out via `ctx.exports.TerraformRunWorkflow.createBatch(...)`.

**Docs:**
* [Rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
* [Workflows Workers API](https://developers.cloudflare.com/workflows/build/workers-api/)
* [Events & Parameters (`waitForEvent` / `sendEvent`)](https://developers.cloudflare.com/workflows/build/events-and-parameters/)
* [Workflows Limits](https://developers.cloudflare.com/workflows/reference/limits/)

---

## 4. Cloudflare Containers (Ephemeral Terraform Runners)

Cloudflare Containers run OCI Linux images inside isolated microVMs co-located with and controlled by **SQLite-backed Durable Objects** (`storage: "sqlite"` is mandatory — `legacy-kv` DOs cannot attach containers).

### 4.1 Instance Types, Limits & Pricing

| Instance Type | vCPU | Memory | Ephemeral Disk | Recommended `terroir` Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **`lite`** (default) | 1/16 (`0.0625`) | 256 MiB | 2 GB | Too small for most Terraform providers (AWS provider alone >300 MiB). |
| **`basic`** | 1/4 (`0.25`) | 1 GiB | 4 GB | Small workspaces (Cloudflare/DNS/GitHub providers only). |
| **`standard-1`** | 1/2 (`0.5`) | **4 GiB** | **8 GB** | **Recommended default** for AWS/GCP/Azure/Kubernetes Terraform runs. |
| **`standard-2`** | 1 | 6 GiB | 12 GB | Large multi-provider workspaces (500–2,000 resources). |
| **`standard-3`** | 2 | 8 GiB | 16 GB | Heavy monorepo / EKS / large state graph runs. |
| **`standard-4`** | 4 | **12 GiB** | **20 GB** | Platform maximum; enterprise-scale workspaces. |
| **Custom** | up to 4 | up to 12 GiB | up to 20 GB | `{ vcpu, memoryMib, diskMb }` (minimum 1 vCPU for custom standard configs; configurable dynamically under `durable-object` scheduling). |

* **Scale-to-zero billing (10 ms increments):** You only pay while a microVM is running (Workers Paid includes monthly allotments: ~25 GiB-hrs memory, 375 vCPU-mins, 200 GB-hrs disk, 1 TB NA/EU egress; overage ~$0.0000025/GiB-s, ~$0.000020/vCPU-s, ~$0.00000007/GB-s).
* **Cold start:** Typically 1–3 seconds for lean images.

### 4.2 Dynamic Multi-Version Terraform Images (`schedulingPolicy: "durable-object"`)

A critical late-2026 feature verified in `@cloudflare/config@1.2.0` (`DurableObjectContainerConfig`) is **`schedulingPolicy: "durable-object"`**:
* Instead of deploying one separate Worker/DO class per Terraform version, declare a `images: Record<string, ContainerImage>` map in `defineContainer({ schedulingPolicy: "durable-object", images: { "tf-1.17": ..., "tf-1.18": ... } })`.
* Inside `RunnerDO`, the Durable Object picks the exact pinned Terraform image via **`this.ctx.container.images["tf-1.17"]`** AND the workspace's configured `instanceType` at start time!
* For workspaces requesting a minor patch version (e.g., `1.17.3`), either pre-build version-pinned images (`tf-1.17`, `tf-1.18`) or embed `tenv`/exact SHA256-verified binary download fallback cached in R2.

### 4.3 `@cloudflare/containers` `Container` Subclass & Runtime API

```typescript
import { Container } from "@cloudflare/containers";

export class RunnerDO extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "5m"; // Auto-stop if idle; MUST renew during long applies!
  enableInternet = true; // Needed for cloud provider APIs & Terraform Registry

  // NEVER put secrets in class-level default envVars!
  envVars = {
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
  };

  override onStart(): void {
    console.log(JSON.stringify({ event: "runner_started" }));
  }

  override onStop(): void {
    console.log(JSON.stringify({ event: "runner_stopped" }));
  }

  override onError(error: unknown): void {
    console.error(JSON.stringify({ event: "runner_error", error: String(error) }));
  }

  async executePhase(req: RunnerPhaseRequest): Promise<RunnerPhaseResult> {
    // 1. Start container & wait for runner daemon on :8080
    await this.startAndWaitForPorts({
      ports: 8080,
      startOptions: {
        enableInternet: true,
        envVars: {
          ...this.envVars,
          RUNNER_MODE: req.phase,
        },
      },
    });

    try {
      // 2. Deliver decrypted vars, R2 presigned/internal download URLs, and ephemeral
      //    TFC_WORKLOAD_IDENTITY_TOKEN strictly over loopback HTTP POST body (NOT Dockerfile/env!)
      const tcpPort = this.ctx.container.getTcpPort(8080);
      const response = await tcpPort.fetch("http://container/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await this.buildRunPayload(req)),
      });

      if (!response.ok || !response.body) {
        throw new Error(`Runner failed to start execution: HTTP ${response.status}`);
      }

      // 3. Stream NDJSON log chunks in real time -> RunLogDO (WebSockets) + R2 archive
      //    AND renew activity timeout on every chunk so sleepAfter never kills a 45m apply!
      const result = await this.consumeLogStream(req.runId, response.body, async () => {
        await this.renewActivityTimeout();
      });

      return result;
    } finally {
      // 4. Hard-destroy microVM after EVERY run for zero cross-run state/secret leakage
      await this.destroy();
    }
  }

  async cancelAndDestroy(): Promise<void> {
    try {
      // Send graceful SIGINT to terraform first via runner daemon, then SIGKILL microVM
      const tcpPort = this.ctx.container.getTcpPort(8080);
      await tcpPort.fetch("http://container/cancel", { method: "POST" }).catch(() => {});
    } finally {
      await this.destroy();
    }
  }
}
```

### 4.4 Container Architecture, Secrets Hygiene & Gotchas

1. **Image Architecture (`linux/amd64` mandatory):** Cloudflare Containers run on x86_64 microVMs. On Apple Silicon Macs, always build with `docker build --platform linux/amd64` or pin `FROM --platform=linux/amd64 ...` in the Dockerfile.
2. **Dockerfile Best Practice for Pinned Terraform (`>1.17`):**
   ```dockerfile
   # syntax=docker/dockerfile:1
   FROM --platform=linux/amd64 alpine:3.21 AS tf-fetch
   ARG TF_VERSION=1.17.0
   ARG TF_SHA256=<verified_sha256>
   RUN apk add --no-cache curl unzip \
     && curl -fsSL "https://releases.hashicorp.com/terraform/${TF_VERSION}/terraform_${TF_VERSION}_linux_amd64.zip" -o /tmp/tf.zip \
     && echo "${TF_SHA256}  /tmp/tf.zip" | sha256sum -c - \
     && unzip /tmp/tf.zip -d /usr/local/bin \
     && chmod +x /usr/local/bin/terraform

   FROM --platform=linux/amd64 alpine:3.21
   RUN apk add --no-cache ca-certificates git openssh-client
   COPY --from=tf-fetch /usr/local/bin/terraform /usr/local/bin/terraform
   COPY ./runner-daemon /usr/local/bin/runner-daemon
   RUN adduser -D -u 10001 runner
   USER runner
   WORKDIR /work
   EXPOSE 8080
   ENTRYPOINT ["/usr/local/bin/runner-daemon"]
   ```
   *(Keep images minimal for fast cold starts; pre-populate a read-only provider plugin mirror in R2 or use `TF_PLUGIN_CACHE_DIR` fetched at run start to avoid hammering `registry.terraform.io`.)*
3. **Streaming Logs — `containerFetch()` vs. `getTcpPort(port).fetch()`:**
   * **`containerFetch()` does NOT support WebSockets** (HTTP only).
   * Use `this.ctx.container.getTcpPort(8080).fetch(...)` for chunked NDJSON/SSE response streaming or WebSocket upgrades.
   * **Keepalive during long runs:** A long `terraform apply` (e.g., RDS/EKS creation taking 30+ minutes) will be killed by `sleepAfter` unless the container emits periodic heartbeat events (every 15–30s) and `RunnerDO` calls `await this.renewActivityTimeout()`.
4. **DO Alarm Ownership Warning:** `@cloudflare/containers` internally uses the Durable Object's single `alarm()` handler to enforce `sleepAfter` and scheduled callbacks. **Do not override `alarm()` directly** on a `Container` subclass — use the SDK's scheduling helpers instead.
5. **Passing Secrets Safely:**
   * Never pass secrets via Dockerfile `ENV`, `buildVars`, or `Container` class default `envVars`.
   * Deliver decrypted Terraform variables and `TFC_WORKLOAD_IDENTITY_TOKEN` in the `/execute` POST payload over the private DO-to-Container loopback (`getTcpPort`), inject them solely into the spawned `terraform` subprocess environment (and write OIDC JWTs to `/dev/shm/tfc_oidc_token` mode `0600` for `AWS_WEB_IDENTITY_TOKEN_FILE` / GCP credential config), scrub any accidental secret echoes in the log streamer, and call `await this.destroy()` (`SIGKILL`) in `finally` so no microVM is ever reused across runs.
6. **Runner lifetime.** [Terroir selects images at startup](../../apps/control-plane/cloudflare.config.ts). The [Durable Object scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/) excludes these instances from application-wide image rollouts. [RunnerDO](../../apps/control-plane/src/runner.ts) sets ten minutes of [inactivity](https://developers.cloudflare.com/containers/api/durable-object-container/) and restores the setting after a restart. Cloudflare sets no [fixed runtime maximum or guaranteed lifetime](https://developers.cloudflare.com/containers/faq/).
7. **Outbound Networking & Private VPCs:** Containers have outbound internet (`enableInternet = true`) by default. If Terraform must reach private internal APIs (e.g., self-hosted GitHub Enterprise, private Kubernetes API, Vault), note that Cloudflare **Workers VPC** (`bindings.vpcNetwork` / `bindings.vpcService`) routes Worker `fetch()` calls through a Cloudflare Tunnel; for Container-originated traffic to private networks, verify current Cloudflare Containers + Tunnel/VPC integration or expose internal proxy endpoints via Worker Service/VPC bindings.

**Docs:**
* [Cloudflare Containers Architecture & Lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)
* [Container Class API (`@cloudflare/containers`)](https://developers.cloudflare.com/containers/api/container-class/)
* [Durable Object Container API (`getTcpPort`)](https://developers.cloudflare.com/containers/api/durable-object-container/)
* [Limits & Instance Types](https://developers.cloudflare.com/containers/platform/limits/)
* [Scheduling Policies (`durable-object`)](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)
* [Rollouts](https://developers.cloudflare.com/containers/configuration/rollouts/)

---

## 5. Cloudflare Secrets Store & Envelope Encryption

### 5.1 Secrets Store Bindings, API & Beta Limits

Cloudflare Secrets Store provides centralized, account-level secrets shared across Workers with unified audit logging and live value updates without Worker redeployments.

* **Config (`cloudflare.config.ts`):**
  ```typescript
  env: {
    KEK_V1: bindings.secretsStoreSecret({
      storeId: "<STORE_ID>", // find via `cf secrets-store stores list`
      secretName: "terroir-kek-v1",
    }),
  }
  ```
* **Runtime API (Asynchronous — NOT a direct string!):**
  ```typescript
  const kekBase64 = await env.KEK_V1.get();
  ```
* **Verified Beta Limits & Gotchas:**
  * **Max secret size: `65,536 bytes` (65 KB).** (Note: an earlier beta cap of 1 KB was raised to 65,536 bytes — see `https://developers.cloudflare.com/secrets-store/manage-secrets/`.)
    * An RSA-2048/3072 private key (~1.7–2.5 KB PEM) *does* fit in Secrets Store if bound statically, though keeping the OIDC RSA private key **envelope-encrypted inside D1** under a Secrets Store KEK allows zero-redeploy automated keypair rollover (`staged -> active -> retiring -> retired`) without modifying `cloudflare.config.ts` bindings.
  * **Account quota (Beta):** Max **100 secrets per account**, **1 store per account**. (Never store per-workspace Terraform variables in Secrets Store — store them envelope-encrypted in DO SQLite / D1!)
  * **No built-in multi-version `get(version)`:** Editing a Secrets Store secret overwrites its value in place across all bound Workers immediately. Therefore, **never edit a KEK in place** without re-wrapping existing ciphertexts first — instead, bind explicit versioned slots (`KEK_V1`, `KEK_V2`, etc.).
  * **Access control:** Deploying a Worker that binds a secret requires **binding permission** and matching consuming-service scope (`workers`); metadata-read permission alone fails at deploy time.
  * **Local development:** Secrets Store values are mocked locally via `.dev.vars` / local simulator; CLI update/delete operations require the secret's **ID**, not its name.

### 5.2 Envelope Encryption Architecture (Rotatable KEK + Per-Object DEKs)

Every sensitive artifact in `terroir` — **R2 state files**, **R2 plan binaries**, **R2 config tarballs**, **sensitive workspace/variable-set values in D1**, and the **OIDC RSA signing key in D1** — uses standardized **2-tier WebCrypto AES-256-GCM envelope encryption**:

```
┌───────────────────────────────────────────────────────────────────────────┐
│ Cloudflare Secrets Store (Account-Level, Audited)                         │
│   KEK_V1 = 32-byte random key (base64, 44B)  [retiring]                   │
│   KEK_V2 = 32-byte random key (base64, 44B)  [active]                     │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ wraps / unwraps (AES-256-GCM, 96-bit IV)
                                ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Envelope Header (JSON metadata / D1 columns / R2 customMetadata)          │
│   { v: 1, alg: "A256GCM", kekId: "v2",                                    │
│     wrappedDek: "<base64(iv12 || ct32 || tag16)>",                        │
│     dataIv: "<base64(iv12)>" }                                            │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ decrypts with per-object 256-bit DEK
                                │ + AAD = "terroir:<type>:<wsId>:<objId>"
                                ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Ciphertext Payload (R2 object body or D1 BLOB/TEXT)                       │
│   AES-256-GCM(DEK, dataIv, plaintext, AAD)                                │
└───────────────────────────────────────────────────────────────────────────┘
```

**Implementation Rules (WebCrypto `crypto.subtle`):**
1. **Per-object random DEK & 96-bit IV:** Generate a fresh 256-bit DEK (`crypto.getRandomValues(new Uint8Array(32))`) and fresh 96-bit IV (`12 bytes`) for every single write. Never reuse a `(key, iv)` pair under AES-GCM!
2. **Mandatory AAD (`additionalData`):** Bind ciphertext cryptographically to its context (e.g., `new TextEncoder().encode("state:" + workspaceId + ":" + stateVersionId)` or `"var:" + workspaceId + ":" + varId`). This prevents an attacker with DB/R2 write access from transplanting a ciphertext from Workspace A into Workspace B to exfiltrate secrets!
3. **Zero-Downtime Key Rotation Workflow:**
   1. Create `terroir-kek-v2` in Secrets Store and bind `KEK_V2` alongside `KEK_V1` in `cloudflare.config.ts`.
   2. Flip `ACTIVE_KEK_ID = "v2"`: all **new writes** wrap DEKs with `KEK_V2`; **reads** inspect `envelope.kekId` and unwrap with `KEK_V1` or `KEK_V2`.
   3. Trigger a **Cloudflare Workflow** (`KeyRotationWorkflow`) that scans rows/objects where `kek_id = 'v1'`, unwraps the 32-byte DEK with `KEK_V1`, re-wraps ONLY the 32-byte DEK with `KEK_V2`, and updates metadata atomically — **zero re-encryption of multi-MB R2 state blobs required!**
   4. Once `COUNT(*) WHERE kek_id = 'v1'` reaches `0` across D1 & R2 metadata, remove `KEK_V1` from `cloudflare.config.ts` and delete `terroir-kek-v1` from Secrets Store.
4. **No long-lived isolate caching of revoked secrets:** Retrieve `KEK` via `await env.KEK_V2.get()` per request/operation (or cache `CryptoKey` strictly for the duration of a single batch) so revocations take effect promptly.
5. **Constant-time token comparison:** Never compare API tokens or webhook HMACs with `===`. Use `crypto.subtle.timingSafeEqual(a, b)` (supported natively in `workerd`) or HMAC verification via `crypto.subtle.verify()`.

**Docs:**
* [Secrets Store Overview & Workers Integration](https://developers.cloudflare.com/secrets-store/integrations/workers/)
* [Secrets Store Access Control](https://developers.cloudflare.com/secrets-store/access-control/)
* [Secrets Store Audit Logs](https://developers.cloudflare.com/secrets-store/audit-logs/)
* [Workers Web Crypto API](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)

---

## 6. Cloudflare Access (Zero Trust) + `terraform login` CLI Auth

### 6.1 Validating Cloudflare Access in Workers (`Cf-Access-Jwt-Assertion` vs. `ctx.access`)

Cloudflare Access provides two authentication signals to Workers:

1. **Native `ctx.access` (`ctx.access.aud`, `await ctx.access.getIdentity()`):**
   * Edge-validated automatically; zero JWT parsing boilerplate; supports local dev mocking via `worker.access.dev` in `cloudflare.config.ts`.
   * **CRITICAL GOTCHA FOR `terroir`:** `ctx.access` is **`undefined`** whenever a Worker uses **Workers Static Assets** (because Cloudflare's internal asset router sits in front of the user Worker and does not propagate `ctx.access`), and it is **not propagated across Service Bindings or RPC calls**!
2. **Manual `Cf-Access-Jwt-Assertion` Header Verification (Mandatory for Static-Asset Full-Stack Workers):**
   * Access always injects the signed RS256 JWT into the **`Cf-Access-Jwt-Assertion`** request header (prefer this header over the `CF_Authorization` cookie, which is not guaranteed on all requests).
   * Verify cryptographically inside Worker middleware:
     1. Fetch & cache the JWKS from `https://<team-name>.cloudflareaccess.com/cdn-cgi/access/certs` (cache in Workers Cache / isolate memory with TTL; refresh on unknown `kid` to survive key rotation).
     2. Verify `RS256` signature via `crypto.subtle` or `jose`.
     3. Strictly assert:
        * `iss === "https://<team-name>.cloudflareaccess.com"` (exact match, no trailing slash)
        * `aud` contains the exact **Application AUD tag** (stored in config/env) — prevents cross-app token replay
        * `exp > now` and `nbf <= now`
     4. Extract `sub` (immutable user ID — use as primary key, **not** mutable `email`!), `email`, and `custom` claims.
   * **Group-to-RBAC Mapping:**
     * Access JWTs carry basic identity claims; to obtain IdP/SCIM group memberships (synced from Okta/Entra/Google Workspace), either configure **OIDC/SAML custom claims** to be passed into the JWT or fetch `https://<team-name>.cloudflareaccess.com/cdn-cgi/access/get-identity` forwarding the `CF_Authorization` cookie on initial session creation/refresh, then cache resolved `(user_sub → team_ids)` in D1/DO.
     * Note from `cloudflare-one` skill: **Access Groups** (Cloudflare objects) are distinct from **IdP/SCIM groups** (identity claims), and group names are **case-sensitive**.
     * **Policy management guardrail:** Always create Access policies through the **reusable policy API (`/access/policies`)** and attach them to applications — never create legacy inline app-scoped policies (`reusable: false`).
     * **GitHub Actions CI:** Follow the [v1 machine-route contract](../architecture/09-implementation-contracts.md). The Worker authenticates CI with a signed GitHub OIDC JWT on the Access Bypass route `/api/v1/ci/token-exchange`.

### 6.2 Path-Based Access Topology + `terraform login` (OAuth2 PKCE `login.v1`)

Stock `terraform` CLI cannot complete interactive browser SSO redirects on `/api/v2/*` or `/oauth/token`. Solve this cleanly with **path-scoped Cloudflare Access Applications** on `tf.example.com`:

| URL Path(s) on `tf.example.com` | Cloudflare Access Application Policy | Worker Authentication Mechanism |
| :--- | :--- | :--- |
| `/*` (Web UI, SPA assets, `/app/*`) | **Allow** (Org IdP + Device Posture / MFA) | Validate `Cf-Access-Jwt-Assertion` JWT -> map to D1 user & RBAC. |
| `/oauth/authorize` (`login.v1` `authz`) | **Allow** (same Org IdP policy) | Validate `Cf-Access-Jwt-Assertion` JWT -> mint single-use PKCE auth code -> redirect to `http://127.0.0.1:<port>/login`. |
| `/.well-known/terraform.json` | **Bypass** (Public) | None (static discovery JSON advertising `tfe.v2`, `state.v2`, `login.v1`). |
| `/.well-known/openid-configuration`<br>`/.well-known/jwks.json` | **Bypass** (Public) | None (public OIDC discovery & RSA JWKS for AWS/GCP/Azure/Vault verifiers). |
| `/oauth/token` | **Bypass** (Public at Access edge) | Worker validates PKCE `code_verifier` (`SHA-256 == code_challenge`), single-use `code` (TTL 60s), and `redirect_uri` -> mints TFC Bearer token. |
| `/api/v2/*` | **Bypass** (Public at Access edge) | Worker validates `Authorization: Bearer <token>` against SHA-256 hashed User / Team / Org / Ephemeral-Run tokens in D1. Browser clients use Access-protected `/api/internal/*` routes. |
| `/webhooks/github` | **Bypass** (Public at Access edge) | Worker validates `X-Hub-Signature-256` HMAC using `crypto.subtle.verify`. |

### 6.3 End-to-End `terraform login tf.example.com` Flow

1. **Service Discovery (`GET /.well-known/terraform.json`):**
   ```json
   {
     "tfe.v2": "/api/v2/",
     "state.v2": "/api/v2/",
     "login.v1": {
       "client": "terraform-cli",
       "grant_types": ["authz_code"],
       "authz": "/oauth/authorize",
       "token": "/oauth/token",
       "ports": [10000, 10010]
     }
   }
   ```
2. **Browser Redirect + Access SSO:** Terraform CLI binds a local loopback listener on `127.0.0.1:<10000..10010>`, generates a PKCE `(code_verifier, code_challenge)`, and opens the user's browser to `https://tf.example.com/oauth/authorize?client_id=terraform-cli&redirect_uri=http://127.0.0.1:10000/login&response_type=code&code_challenge=...&code_challenge_method=S256&state=...`.
3. **Cloudflare Access intercepts `/oauth/authorize`:** User authenticates via corporate IdP (SSO/MFA/WARP posture). Access injects `Cf-Access-Jwt-Assertion` and forwards to our Worker.
4. **Worker validates & issues PKCE code:** Worker verifies `Cf-Access-Jwt-Assertion`, validates `redirect_uri` strictly matches `^http://(127\.0\.0\.1|localhost):(1000[0-9]|10010)/`, optionally renders a 1-click consent page ("Authorize Terraform CLI for `alice@example.com`?"), stores a single-use `code` (bound to `user_id`, `code_challenge`, `redirect_uri`, `expires_at = now + 60s`) in D1/DO, and redirects `302` back to `http://127.0.0.1:<port>/login?code=...&state=...`.
5. **CLI Token Exchange (`POST /oauth/token`):** Terraform CLI posts `(grant_type=authorization_code, code, code_verifier, redirect_uri, client_id)` directly to `/oauth/token` (bypassed from Access redirects!). Worker atomically consumes the `code` (`DELETE ... RETURNING *`), verifies `BASE64URL(SHA256(code_verifier)) === code_challenge`, mints a high-entropy token (`crypto.getRandomValues(32 bytes)`), stores only its **SHA-256 hash** in D1 `api_tokens`, and returns `{ "access_token": "<token>", "token_type": "bearer" }`.
6. **CLI Storage:** Terraform saves the token in `~/.terraform.d/credentials.tfrc.json` and sends `Authorization: Bearer <token>` on all subsequent `/api/v2/*` requests. Users can revoke CLI tokens anytime from the Web UI; revocations take effect immediately.

**Docs:**
* [Validate Cloudflare Access JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
* [Cloudflare Access on Workers (`ctx.access`)](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
* [Access Policies & Reusable Policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)
* [Terraform Login Protocol (`login.v1`)](https://developer.hashicorp.com/terraform/internals/login-protocol)

---

## 7. Storage Topology on `workerd`: D1 vs. Durable Objects SQLite vs. R2

A single-organization Terraform Cloud service has three distinct consistency, cardinality, and payload profiles. Combining **D1**, **SQLite-backed Durable Objects**, and **R2** plays to each primitive's exact strengths while avoiding every platform bottleneck.

### 7.1 Primitive Comparison & Verified 2026 Limits

| Dimension | **Cloudflare D1** | **Durable Objects (SQLite)** | **Cloudflare R2** |
| :--- | :--- | :--- | :--- |
| **Max Storage** | **10 GB / DB** (Paid; 500 MB Free) — hard cap, cannot be raised | **10 GB / DO** (Paid; 5 GB pool Free); unlimited DO instances | **Unlimited** bucket; **5 TiB / object** (5 GiB single-part PUT; 4.995 TiB multipart up to 10,000 parts × ≥5 MiB) |
| **Max Row / Value** | SQLite row/statement limits | **8 MB / row or BLOB** | 5 TiB / object |
| **Consistency & Scaling** | Single primary writer + opt-in **global Read Replication** with **`env.DB.withSession()`** (sequential read-your-writes consistency at zero extra cost) | **Strong consistency**, single-threaded actor co-located with synchronous SQLite (`ctx.storage.sql.exec()`, `transactionSync()`) | **Strong read-after-write consistency**, atomic conditional operations (`onlyIf` / `If-None-Match`), zero egress fees |
| **Real-Time Connections** | None | **WebSocket Hibernation API** (`ctx.acceptWebSocket`, `ws.serializeAttachment` ≤ **16 KB**, zero duration charge while idle!) | None (supports HTTP Range Requests for cold log streaming) |
| **Scheduling** | External Cron Triggers | **1 alarm per DO** (`setAlarm`, replaces previous) | Bucket lifecycle expiration rules |
| **Presigned URLs** | N/A | N/A | **Not on native R2 binding** — sign via S3 API using `aws4fetch` or AWS SDK v3 (`nodejs_compat`), max **7 days** (`GET`/`HEAD`/`PUT`/`DELETE` only; no S3 POST) |

### 7.2 Recommended Ownership Matrix for `terroir`

```
┌────────────────────────────────────────────────────────────────────────────┐
│ D1 (Single Org Relational Metadata DB · withSession() Read Replication)    │
│ • Organizations, Projects, Workspaces catalog (names, tags, VCS repo,      │
│   terraform_version, auto_apply, execution_mode, search/filtering)         │
│ • Users (keyed by Access `sub`), Teams, IdP Group mappings, granular RBAC  │
│ • API Tokens (SHA-256 hashes, scopes, expiry, last_used_at, revocation)    │
│ • Variable Sets & Workspace Variables (metadata + envelope-encrypted vals) │
│ • OIDC Signing Keys (public JWK + KEK-wrapped RSA private key)             │
│ • Global Run Index & Audit Log Index (immutable append-only audit trail)   │
└────────────────────────────────────────────────────────────────────────────┘
           │ Metadata queries & RBAC checks        ▲ Asynchronous status/audit sync
           ▼                                       │
┌────────────────────────────────────────────────────────────────────────────┐
│ Durable Objects (SQLite, `storage: "sqlite"`)                              │
│                                                                            │
│ 1. WorkspaceDO (`getByName(workspaceId)`) — Strong Coordination Atom       │
│    • Authoritative Workspace Lock (lock_id, owner, operation, created_at,  │
│      atomic LOCK/UNLOCK/FORCE-UNLOCK via synchronous `transactionSync()`)  │
│    • Monotonic State Lineage & Serial Enforcement (rejects stale serials   │
│      or mismatched lineage before committing new state version pointer)    │
│    • Strict FIFO Run Queue (serializes non-speculative runs; wakes next    │
│      queued Workflow via `sendEvent({ type: "queue_turn_granted" })`)      │
│    • Hibernating WebSockets (`ctx.acceptWebSocket` + tags) pushing <100ms  │
│      workspace/run/lock state deltas to authorized UI clients              │
│                                                                            │
│ 2. RunLogDO (`getByName(runId)`) — Hot Log Fan-Out (ephemeral)             │
│    • Receives streamed NDJSON/ANSI log chunks from RunnerDO                │
│    • Broadcasts live chunks to Hibernating WebSocket subscribers           │
│    • Buffers chunks & flushes compressed final log to R2 on run completion │
│                                                                            │
│ 3. RunnerDO (`getByName(phase + "-" + runId)`) — Container Controller      │
│    • Extends `@cloudflare/containers` `Container` (multi-image DO policy)  │
│    • Spins up fresh microVM per phase, renews activity, streams logs,      │
│      calls `destroy()` in `finally`                                        │
└────────────────────────────────────────────────────────────────────────────┘
           │ Write-once encrypted artifacts (onlyIf: etagDoesNotMatch: "*")
           ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ R2 (`ARTIFACTS_BUCKET` · Envelope-Encrypted Blobs & Immutable Archives)    │
│ • `states/<wsId>/<serial>-<svId>.tfstate.enc`   (encrypted state JSON)     │
│ • `states/<wsId>/<serial>-<svId>.outputs.enc`   (encrypted parsed outputs) │
│ • `configs/<cvId>.tar.gz.enc`                   (uploaded HCL tarballs)    │
│ • `plans/<runId>.tfplan.enc`                    (encrypted binary plans)   │
│ • `plans/<runId>.json.enc`                      (structured plan JSON)     │
│ • `logs/<runId>/<phase>.log.gz`                 (archived run logs, Range) │
│ • `provider-mirror/...`                         (optional plugin cache)    │
└────────────────────────────────────────────────────────────────────────────┘
```

### 7.3 Key Transactional & Consistency Patterns

1. **Atomic State Version Commit (R2 + `WorkspaceDO` SQLite):**
   * *Step 1 (outside DO lock contention):* Encrypt state payload with a fresh 256-bit DEK + AAD (`state:<wsId>:<svId>`), compute MD5/SHA-256, and upload to R2 at an **immutable key** (`states/<wsId>/<serial>-<svId>.tfstate.enc`) with `onlyIf: { etagDoesNotMatch: "*" }`.
   * *Step 2 (inside `WorkspaceDO` `transactionSync()`):* Atomically verify (a) caller holds the current workspace `lock_id` (if locked), (b) `lineage` matches existing workspace lineage (if any), and (c) `serial > current_serial`. Insert the new `state_versions` pointer row and update `current_state_version_id`. Because `transactionSync()` is **strictly synchronous** (no `async`/`await` inside!), it guarantees zero interleaving races and automatic rollback on exception.
   * *Step 3:* Mirror state metadata summary to D1 asynchronously (or in the API response path) so org-wide queries remain searchable without bottlenecking on a global DO.
2. **D1 Read-Your-Writes Consistency (`withSession()`):**
   * When Read Replication is enabled on D1, always create a session (`const session = env.DB.withSession(request.headers.get("X-D1-Bookmark") ?? "first-primary")`) for API/UI requests that mutate then read (e.g., creating a workspace and immediately redirecting to it), and propagate the returned bookmark token across requests.
3. **Never Use a Single Global DO:**
   * Always shard coordination **per workspace** (`WorkspaceDO.getByName(workspaceId)`) and **per run** (`RunLogDO.getByName(runId)`, `RunnerDO.getByName(...)`). Use D1 for org-wide listing, filtering, search, and RBAC.
4. **Durable Object Anti-Patterns to Avoid:**
   * Never call `ctx.blockConcurrencyWhile()` on normal requests (use it **only** in the constructor for idempotent `CREATE TABLE IF NOT EXISTS` schema initialization) and never hold it across `fetch()` or external I/O.
   * Always **persist to SQLite first, update in-memory cache second** — in-memory state vanishes on eviction or hibernation.
   * Keep WebSocket `serializeAttachment()` payloads compact (`{ userId, permissions, subscribedRunId }`, well under the 16 KB cap) so waking from hibernation requires zero extra storage reads to enforce RBAC.
   * Never buffer unbounded request/response bodies (state uploads, config tarballs, logs) with `await request.text()` or `arrayBuffer()` in Workers (128 MiB isolate RAM limit!) — stream `ReadableStream` bodies directly to R2 / WebCrypto chunking or container loopback.

**Docs:**
* [Choose a Data or Storage Product (D1 vs. DO SQLite)](https://developers.cloudflare.com/workers/platform/storage-options/)
* [D1 Limits & Sessions API](https://developers.cloudflare.com/d1/platform/limits/)
* [Durable Objects SQLite Storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
* [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
* [Durable Objects WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
* [R2 Limits, Workers API & Presigned URLs](https://developers.cloudflare.com/r2/platform/limits/)
* [Workers Best Practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/)

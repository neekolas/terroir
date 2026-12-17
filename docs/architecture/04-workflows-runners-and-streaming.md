# 04 — Workflows, Ephemeral Runners & Unified Log Streaming

> [Implementation contracts](09-implementation-contracts.md) govern v1 scope, defaults and safety checks. [Stock client behavior](../research/terraform-client-contract.md) governs the wire protocol.

**Status:** v1.0 Engineering Design  
**Target Primitives:** Cloudflare Workflows (`WorkflowEntrypoint`), Cloudflare Containers (`@cloudflare/containers`), 7 SQLite Durable Objects (`ProjectDO`, `WorkspaceDO`, `RunDO`, `VariableSetDO`, `RunnerDO`, `OrgHubDO`, `AuditSinkDO`), Cloudflare R2, Secrets Store  
**Cross-References:** [03-tfc-api-and-webhooks.md](./03-tfc-api-and-webhooks.md) · [08-github-actions-and-inbound-oidc.md](./08-github-actions-and-inbound-oidc.md) · [PRD v1.0](../product/prd-1.0.md) · [Cloudflare Primitives](../research/cloudflare-primitives.md)

---

## 1. Execution Architecture Overview

Terraform runs combine three notoriously hard serverless execution properties: **long wall-clock durations** (30–90+ minute `terraform apply`s), **days-long human approval gates** (zero compute while paused), and **strict at-most-once mutation safety** with live multi-megabyte log streaming.

Orchestrating runs inside Durable Object `alarm()` loops fails both Cloudflare's 15-minute alarm wall-time ceiling and isolate-reset request-signal aborts (`enable_request_signal` SIGKILLs). Instead, `terroir` cleanly separates **durable orchestration** (`RunWorkflow` / `DriftWorkflow`), **actor coordination & hot log fan-out** (`WorkspaceDO` / `RunDO` / `VariableSetDO` / `OrgHubDO` / `AuditSinkDO`), and **ephemeral compute** (`RunnerProvider` -> `RunnerDO` Cloudflare Containers):

```mermaid
flowchart TB
    subgraph Orchestration["Cloudflare Workflows (Durable Orchestration)"]
        RWF["RunWorkflow<br/>(Unlimited step wall-time · waitForEvent)"]
        DWF["DriftWorkflow<br/>(Native Cron schedules · Batch fan-out)"]
    end

    subgraph Actors["Noun-per-DO Actors (SQLite Durable Objects)"]
        WSDO["WorkspaceDO<br/>FIFO Queue · Lock · State CAS · Drift Health"]
        RUNDO["RunDO<br/>Run/Plan/Apply State Machine + Hot Log Buffer + Hibernated WS"]
        VSETDO["VariableSetDO(s)<br/>Encrypted Set Vars"]
        HUBDO["OrgHubDO<br/>TanStack DB Sync Hub"]
        AUDITDO["AuditSinkDO<br/>JSONL Batcher"]
    end

    subgraph RunnerPort["packages/runner-port (Portable RunnerProvider Port)"]
        PORT["RunnerProvider Interface<br/>(v1.0: CloudflareContainerRunner · Future: Agent Pool / K8s / ECS)"]
        RUNNERDO["RunnerDO (Container DO per phase)<br/>schedulingPolicy: durable-object · standard-1 (4 GiB)"]
        CTR["containers/tf-runner (Single lean linux/amd64)<br/>Startup TF >1.17 install (SHA-256 + sig verified)<br/>Optional R2 binary cache · backend 'http' + -json · Zero Creds"]
    end

    subgraph Storage["R2 (Native SSE-C) + Secrets Store + D1 + Isolated OIDC Gateway"]
        R2["Cloudflare R2 (ssecKey Zero-Copy)<br/>Raw .tfstate JSON · Plans · Workdirs · Configs<br/>Optional TF Binary Cache · Archived Logs · Audit JSONL"]
        SS["Secrets Store (v1.0 single active slot)<br/>PQ_KEK_PRIV_V1 (X-Wing: ML-KEM-768 + X25519)<br/>v1.1 rotation-ready via pq_kek_id"]
        D1["D1 (withSession)<br/>Org/RBAC/Dir/VarSet/OIDC Config Index"]
        OIDCGW["Isolated OIDC Gateway Worker<br/>(terroir-oidc-gateway · workersDev: false)<br/>Private RPC env.OIDC_GATEWAY<br/>Cloudflare Managed OIDC -> AWS/GCP STS"]
    end

    RWF <--> WSDO & RUNDO & VSETDO & PORT
    DWF --> D1 & WSDO & PORT
    PORT --> RUNNERDO
    RUNNERDO <-->|"Loopback HTTP :8080<br/>(getTcpPort)"| CTR
    RUNNERDO <-->|"Private RPC<br/>mintRunCredentials()"| OIDCGW
    CTR -->|"backend 'http' + tfc_exec_ cred refresh<br/>Bearer <tfc_exec_token>"| WSDO
    WSDO <-->|"Zero-Copy SSE-C<br/>get/put({ ssecKey })"| R2
    RUNNERDO -->|"Hot Chunks + TF -json Events"| RUNDO
    RUNNERDO <-->|"SSE-C Artifact Relay"| R2 & SS
    RUNDO -->|"Archive .log.blk + .idx"| R2
    WSDO & RUNDO --> HUBDO
    WSDO & RUNDO & RWF --> AUDITDO --> R2
```

*(Note on `RunDO` consolidation: `RunDO` unifies the per-run/plan/apply/config-version state machine and hot chunked log fan-out into one SQLite Durable Object per run, replacing any separate `RunLogDO` actor and eliminating cross-DO log-to-status races such as the `ETX` / confirmation-checkpoint barrier.)*

---

## 2. Portable `RunnerProvider` Port Interface (`packages/runner-port`)

To ensure v1.0 runs natively on ephemeral **Cloudflare Containers** while keeping post-1.0 **Self-Hosted Agent Pools, Kubernetes Jobs, AWS ECS Fargate**, and **local Miniflare/Docker CI harnesses** completely pluggable, `RunWorkflow` and `DriftWorkflow` never import `@cloudflare/containers` directly. All execution flows through **`packages/runner-port`**:

```typescript
// packages/runner-port/src/types.ts
export type ExecutionPhase = "plan" | "apply" | "drift";

export type RunnerInstanceTier =
  | "basic"       // 0.25 vCPU, 1 GiB RAM, 4 GB disk
  | "standard-1"  // 0.5 vCPU,  4 GiB RAM, 8 GB disk  (v1.0 default)
  | "standard-2"  // 1 vCPU,    6 GiB RAM, 12 GB disk
  | "standard-3"  // 2 vCPU,    8 GiB RAM, 16 GB disk
  | "standard-4"; // 4 vCPU,   12 GiB RAM, 20 GB disk

export interface PhaseCliOptions {
  readonly isDestroy: boolean;
  readonly refresh: boolean;
  readonly refreshOnly: boolean;
  readonly minimalRefresh: boolean;      // Terraform >= 1.17 (-minimal-refresh)
  readonly allowEmptyApply: boolean;
  readonly savePlan: boolean;
  readonly targetAddrs: readonly string[];
  readonly replaceAddrs: readonly string[];
  readonly workingDirectory: string;
}

export interface ResolvedVariableRef {
  readonly key: string;
  readonly category: "terraform" | "env";
  readonly hcl: boolean;
  readonly sensitive: boolean;
  readonly sourceKind: "global_set" | "project_set" | "workspace_set" | "workspace" | "cli_run";
  readonly sourceId: string;
  /** Plaintext ONLY for non-sensitive vars; sensitive vars are decrypted JIT inside RunnerDO */
  readonly plaintextValue?: string;
  readonly varId: string;
}

export interface PhaseExecutionSpec {
  readonly runId: string;
  readonly phaseId: string;              // plan-* or apply-*
  readonly phase: ExecutionPhase;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly organizationName: string;
  readonly terraformVersion: string;     // >1.17, e.g. "1.17.3"
  readonly instanceTier: RunnerInstanceTier;
  readonly configVersionR2Key: string;
  readonly currentStateRef: {
    readonly stateVersionId: string;
    readonly r2Key: string;
    readonly lineage: string;
    readonly serial: number;
  } | null;
  readonly savedPlanR2Key?: string;      // Present on apply phase
  readonly workdirR2Key?: string;        // Carried from plan -> apply
  readonly cliOptions: PhaseCliOptions;
  readonly variableRefs: readonly ResolvedVariableRef[];
  readonly oidcProviderIds: readonly string[];
  readonly deadlineMs: number;           // Default: 60m plan, 120m apply
}

/** Compact (< 1 MiB) result returned across Cloudflare Workflow step boundaries */
export interface PhaseResult {
  readonly runId: string;
  readonly phase: ExecutionPhase;
  readonly exitCode: number;
  readonly succeeded: boolean;
  readonly hasChanges: boolean;
  readonly resourceAdditions: number;
  readonly resourceChanges: number;
  readonly resourceDestructions: number;
  readonly resourceReplacements: number;
  readonly resourceImports: number;
  readonly planArtifactKey?: string;         // SSE-C encrypted binary tfplan in R2
  readonly planJsonRedactedKey?: string;     // SSE-C encrypted redacted JSON diff in R2
  readonly workdirArchiveKey?: string;       // SSE-C encrypted scrubbed workdir in R2
  readonly stateCommitSummary?: {
    readonly initialSerial: number;
    readonly finalSerial: number;
    readonly finalStateVersionId: string | null;
    readonly checkpointCount: number;        // Mid-apply + final backend "http" POST checkpoints
    readonly stateDelta: boolean;            // True ONLY if final serial/md5 changed vs initial
  };
  readonly logArchive: {
    readonly r2BlockKey: string;             // runs/<ws>/<run>/<phase>.log.blk
    readonly r2IndexKey: string;             // runs/<ws>/<run>/<phase>.idx
    readonly totalBytes: number;
    readonly totalLines: number;
    readonly sha256: string;
  };
  readonly driftedResources?: readonly {
    readonly address: string;
    readonly type: string;
    readonly actions: readonly string[];
  }[];
  readonly durationMs: number;
  readonly terminationReason: "completed" | "tf_error" | "canceled" | "force_canceled" | "timeout" | "infra_error";
}

export interface RunnerMutationReceipt {
  readonly runId: string;
  readonly phase: ExecutionPhase;
  readonly state: "preparing" | "dispatched" | "state_committed" | "completed" | "failed" | "canceled";
  readonly stateCommitReceiptId?: string;
  readonly stagedPartialStateR2Key?: string;
  readonly updatedAt: number;
}

export interface RunnerHealth {
  readonly provider: string;
  readonly healthy: boolean;
  readonly activePhases: number;
  readonly maxConcurrency: number;
}

/**
 * Hexagonal Port implemented by CloudflareContainerRunner (v1.0),
 * LocalDockerRunnerProxy (Miniflare/CI), and future AgentPoolRunner / K8sJobRunner.
 */
export interface RunnerProvider {
  readonly name: string;
  startPhase(spec: PhaseExecutionSpec): Promise<PhaseResult>;
  cancelPhase(runId: string, phase: ExecutionPhase): Promise<void>;
  destroyPhase(runId: string, phase: ExecutionPhase): Promise<void>;
  inspectReceipt(runId: string, phase: ExecutionPhase): Promise<RunnerMutationReceipt | null>;
  getHealth(): Promise<RunnerHealth>;
}
```

**Local Testing Advantage:** Because Miniflare cannot natively bind `@cloudflare/containers` `Container` subclasses in unit tests, Tier 1/2 tests swap in `LocalDockerRunnerProxy` implementing `RunnerProvider` against a local Docker container or in-process mock runner while exercising the exact same `RunWorkflow`, `RunDO`, and `WorkspaceDO` code paths.

---

## 3. v1.0 Adapter — `CloudflareContainerRunner` (`RunnerDO` + `containers/tf-runner`)

### 3.1 `cloudflare.config.ts` Container Declaration

Using `@cloudflare/config` (`cf` CLI v1.1+) with **`schedulingPolicy: "durable-object"`**, `terroir` builds and deploys **ONE single lean runner container image** (`containers/tf-runner/Dockerfile`). Instead of maintaining a static multi-image map (`tf-1.17`, `tf-1.18`, ...) that requires Docker rebuilds and `cf deploy` for every patch release, `RunnerDO` dynamically selects the workspace's `instanceType` (`standard-1` .. `standard-4`) and passes the workspace's pinned `terraform_version` (`>=1.17.3`, e.g., `1.17.3`, `1.18.0`) to `runner-daemon` on startup:

```typescript
// cloudflare.config.ts (excerpt)
import { defineContainer, exports } from "cf/config";

export const tfRunner = defineContainer({
  name: "terroir-runner",
  schedulingPolicy: "durable-object",
  observability: { enabled: true },
  images: { runner: { dockerfile: "./containers/tf-runner/Dockerfile" } },
});

// Inside worker.exports:
// RunnerDO: exports.durableObject({ storage: "sqlite", container: tfRunner })
```

Deployments MUST use safe rollout flags so code pushes never kill active applies:
```bash
cf deploy --mode production \
  --durable-objects-code-update-mode deferred \
  --durable-objects-code-update-max-delay 3600 \
  --containers-rollout gradual
```

### 3.2 Single Lean `linux/amd64` Runner Image (`containers/tf-runner/Dockerfile`) & Startup Version Installer

```dockerfile
# syntax=docker/dockerfile:1
# Optional: pre-bake read-only filesystem mirror for common org providers (AWS, GCP, Cloudflare, GitHub, Random)
FROM --platform=linux/amd64 alpine:3.21 AS provider-mirror
ARG MIRROR_TF_VERSION=1.17.3
RUN apk add --no-cache curl unzip \
  && curl -fsSL "https://releases.hashicorp.com/terraform/${MIRROR_TF_VERSION}/terraform_${MIRROR_TF_VERSION}_linux_amd64.zip" -o /tmp/tf.zip \
  && unzip /tmp/tf.zip -d /tmp/bin && chmod 0755 /tmp/bin/terraform
COPY ./mirror-providers.tf /tmp/mirror/main.tf
RUN cd /tmp/mirror \
  && /tmp/bin/terraform providers mirror -platform=linux_amd64 /opt/tf/provider-mirror

FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache ca-certificates curl unzip gnupg git openssh-client zstd tar
COPY --from=provider-mirror /opt/tf/provider-mirror /opt/tf/provider-mirror
COPY ./hashicorp-release-key.asc /opt/tf/hashicorp-release-key.asc
COPY ./terraform.tfrc /opt/tf/terraform.tfrc
COPY ./bin/runner-daemon /usr/local/bin/runner-daemon

# Root-owned read-only signing key, provider mirror & daemon; unprivileged UID 10001 runtime user
RUN gpg --batch --no-default-keyring --keyring /opt/tf/hashicorp.gpg --import /opt/tf/hashicorp-release-key.asc \
  && chmod -R a-w /opt/tf/provider-mirror /opt/tf/terraform.tfrc /opt/tf/hashicorp.gpg \
  && adduser -D -u 10001 -h /work runner \
  && mkdir -p /work/run /work/cache /work/bin && chown -R runner:runner /work && chmod 0700 /work

USER runner
WORKDIR /work
ENV TF_CLI_CONFIG_FILE=/opt/tf/terraform.tfrc \
    TF_IN_AUTOMATION=1 \
    TF_INPUT=0 \
    CHECKPOINT_DISABLE=1 \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_NOSYSTEM=1

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/runner-daemon"]
```

#### Startup Terraform Installation, Integrity Verification & Cold-Start Tradeoff

On every phase startup (`POST http://container/execute`), before running `terraform init`:
1. **Strict Version Guard:** `runner-daemon` validates `spec.terraformVersion` against strict semver (`>=1.17.3`, e.g., `1.17.3`, `1.18.0`; rejects path traversal or `<1.17` versions).
2. **Trusted Download (HashiCorp Releases or Optional R2 Binary Cache):**
   - By default, downloads `terraform_<ver>_linux_amd64.zip`, `terraform_<ver>_SHA256SUMS`, and `terraform_<ver>_SHA256SUMS.sig` from HashiCorp's trusted release repository (`https://releases.hashicorp.com/terraform/<ver>/...`) or a configured trusted mirror URL.
   - **Optional R2 Binary Cache (`ARTIFACTS_BUCKET`):** When enabled, `RunnerDO` passes a short-lived signed Worker relay URL pointing to `ARTIFACTS_BUCKET` (`tf-binaries/<ver>/terraform_<ver>_linux_amd64.zip`, populated lazily on first fetch by the control plane) so the container pulls from Cloudflare's edge network with zero R2 credentials inside the microVM.
3. **Mandatory Cryptographic Integrity Check:** Before unzipping or executing, `runner-daemon` verifies:
   - The detached GPG signature (`terraform_<ver>_SHA256SUMS.sig`) against the read-only baked HashiCorp release signing keyring (`/opt/tf/hashicorp.gpg`), AND
   - The SHA-256 digest of `terraform_<ver>_linux_amd64.zip` against the verified `terraform_<ver>_SHA256SUMS` manifest.
   - Any checksum or signature mismatch aborts the phase immediately (`infra_error`) without unpacking or executing the binary.
4. **Explicit Tradeoff:** Installing Terraform on startup adds **~1–3 seconds** to phase cold start (mitigated to sub-second when the optional R2 binary cache in `ARTIFACTS_BUCKET` is enabled), in exchange for **maximum version flexibility**: workspaces can pin or upgrade to any Terraform `>=1.17.3` release immediately with **zero container image rebuilds and zero `cf deploy` rollouts**.
- **Baseline Sizing:** Default `instanceType` is **`standard-1`** (`0.5 vCPU`, **`4 GiB RAM`**, `8 GB` ephemeral disk) — sufficient for large providers (`hashicorp/aws` alone exceeds 300 MiB RSS). Workspaces can override up to `standard-4` (`4 vCPU`, `12 GiB RAM`, `20 GB` disk).
- **Provider Mirror (`terraform.tfrc`):** Configures `filesystem_mirror { path = "/opt/tf/provider-mirror" }` with `direct {}` fallback, cutting `terraform init` cold start from ~15s to `<2s`.

### 3.3 Native `backend "http"` Execution & Zero-Ambient-Credentials Model

The container executes untrusted user Terraform HCL, `external` data sources, and `local-exec` provisioners. Rather than building a custom state-sync shim inside the container or handing R2 credentials to the microVM, `terroir` combines **stock Terraform's native `backend "http"`** with **R2 native SSE-C (`ssecKey`) zero-copy streaming** at the Worker boundary:

1. **Injected `_terroir_backend_override.tf.json` (Stock `backend "http"`):**
   - Right before `terraform init`, `runner-daemon` writes a tiny `_terroir_backend_override.tf.json` into the workspace working directory (leveraging Terraform's standard `*_override.tf.json` merge semantics to supersede any user `cloud {}` or `backend {}` block):
     ```json
     {
       "terraform": {
         "cloud": null,
         "backend": {
           "http": {
             "address": "https://tf.<org>.internal/internal/tf-http-backend/v1/workspaces/<wsId>/state",
             "lock_address": "https://tf.<org>.internal/internal/tf-http-backend/v1/workspaces/<wsId>/lock",
             "unlock_address": "https://tf.<org>.internal/internal/tf-http-backend/v1/workspaces/<wsId>/unlock",
             "lock_method": "POST",
             "unlock_method": "DELETE",
             "update_method": "POST",
             "retry_max": 3,
             "retry_wait_min": 2,
             "retry_wait_max": 10
           }
         }
       }
     }
     ```
   - Set `TF_HTTP_USERNAME=run` and `TF_HTTP_PASSWORD` to the per-phase token. Stock Terraform sends Basic over HTTPS. Never store the password in configuration or plan files.
   - **Stock `terraform` natively handles:** state reads (`GET`), periodic checkpoints (no guarantee after each mutation), HTTP backoff retries, and `LOCK`/`UNLOCK` (`POST`/`DELETE`).
   - `_terroir_backend_override.tf.json` is strictly excluded from the plan->apply workdir carry archive so the token is never written to R2.
2. **Zero Ambient Cloud, R2, or Encryption Credentials Inside Container:**
   - **Zero R2 credentials and zero SSE-C / Secrets Store encryption keys ever enter the container.** Only approved bootstrap execution may have Cloudflare provider credentials and its run-scoped management token. Ordinary runs never receive platform credentials, R2 S3 keys, D1 credentials, Secrets Store bindings, or org/user Bearer tokens.
   - Never pass secrets in Dockerfile `ENV`, `buildArgs`, or `Container.envVars` class defaults.
3. **Scoped Per-Phase `EXECUTOR_SERVICE` Token (`<tfc_exec_token>`):**
   - Minted by `RunnerDO` right before starting a phase: HMAC-SHA256-signed compact token containing `{ sub: "executor_service", runId, workspaceId, phase, runnerDoId, nonce, exp: now + deadlineMs }`.
   - Verified by `/internal/tf-http-backend/v1/...` and `/internal/executor/v1/...` Worker relays (6-tier token partitioning):
     - **`plan` / `drift` token:** Read-only on `GET .../state`, `GET` config tarball, `PUT` plan binary / redacted plan JSON / scrubbed workdir. **`POST .../state` returns `403 Forbidden`!**
     - **`apply` token:** Allowed `GET/POST .../state` and `POST/DELETE .../lock|unlock` on the bound `workspaceId` ONLY while `WorkspaceDO` confirms `runId` owns the active apply lock; allowed `GET` saved plan & workdir.
     - **Always Forbidden (`403`):** Approving/confirming runs, reading any other workspace/run, mutating variables, minting API tokens, or calling `/api/v2/*` management routes.
   - Revoked immediately when `RunnerDO` finishes or cancels the phase.
4. **R2 Native SSE-C (`ssecKey`) Zero-Copy Streaming — NO Custom `TFC1` Chunked AEAD Framing:**
   - All R2 state, config, plan, and workdir objects are encrypted at rest by **Cloudflare R2 native SSE-C** using a 256-bit `ssecKey` generated per object and wrapped under the active public key.
   - State blobs are stored as **raw `.tfstate` JSON** directly in R2 — **no custom binary envelope or chunked AEAD framing**.
   - Reads and writes stream **zero-copy** through `workerd` via `env.STATE_BUCKET.get(key, { ssecKey })` (`return new Response(obj.body)`) and `env.STATE_BUCKET.put(key, boundedStream, { ssecKey, onlyIf: { etagDoesNotMatch: "*" } })`.
5. **Loopback HTTP POST Secret & Gateway-Exchanged STS Credential Delivery (Zero Raw OIDC JWTs in Container):**
   - `RunnerDO` decrypts sensitive variables JIT from `WorkspaceDO` / `VariableSetDO`s inside the trusted DO isolate (envelope-encrypted with Secrets Store KEKs) and calls **`env.OIDC_GATEWAY.mintRunCredentials({ bindingKey, provider, roleArn, runId, phase, durationSeconds })`** over the private Workers RPC Service Binding to the isolated `terroir-oidc-gateway` Worker (`apps/oidc-gateway/`, `workersDev: false`, no public routes).
   - Inside `terroir-oidc-gateway`, the gateway calls `await env[bindingKey].getToken()` (Cloudflare Managed OIDC JWT, `iss = https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`, `exp = iat + 300`), immediately exchanges it with **AWS STS (`AssumeRoleWithWebIdentity`, `RoleSessionName = "terroir-${runId}"`, 15–60 min credentials)**, **GCP STS (`v1/token` -> IAM `generateAccessToken`, 60 min token)**, or a custom provider's OAuth2 RFC 8693 token endpoint, and returns **only** the short-lived cloud session credentials.
   - `RunnerDO` transmits decrypted variables, initial short-lived cloud session credentials / loopback refresh config, and the scoped `<tfc_exec_token>` strictly inside the **`POST http://container/execute` JSON body** over Cloudflare's private DO-to-Container loopback via **`this.ctx.container.getTcpPort(8080).fetch(...)`**.
   - Inside `runner-daemon`:
     - **Zero Raw Cloudflare OIDC JWTs Enter the Container:** Neither `TFC_WORKLOAD_IDENTITY_TOKEN` nor any raw Cloudflare OIDC JWT is ever written to `/dev/shm` or environment variables.
     - **Automatic Credential Refresh for Arbitrarily Long Applies (Solving Cloudflare's 5-Min JWT TTL):** Rather than pushing OIDC JWTs into the container, `runner-daemon` configures standard cloud SDK loopback credential refresh authenticated with the run-scoped `<tfc_exec_token>`:
       - **AWS:** Sets `AWS_CONTAINER_CREDENTIALS_FULL_URI=https://tf.<org>.internal/internal/tf-credentials/v1/workspaces/<wsId>/runs/<runId>/aws` and `AWS_CONTAINER_AUTHORIZATION_TOKEN=Bearer <tfc_exec_token>` (standard AWS SDK container credentials provider, auto-refreshing seamlessly across multi-hour applies via `env.OIDC_GATEWAY.mintRunCredentials()`).
       - **GCP.** Use the metadata adapter described in [09](09-implementation-contracts.md). Prove token refresh with the real provider before claiming support.
     - Terraform variables (`category: "terraform"`) are written to `zz_terroir.auto.tfvars` using a strict zero-dependency HCL expression scanner (preventing HCL comment/heredoc/interpolation breakout).
     - **Dual-Layer Redaction:** Both `runner-daemon` and `RunnerDO` scrub all sensitive variable values (exact + base64/URL-encoded variants), short-lived STS session tokens/access keys, and `<tfc_exec_token>` before any chunk reaches `RunDO` or R2.
6. **Live Structured Progress via `terraform plan/apply -json`:**
   - `runner-daemon` invokes stock `terraform plan -json` and `terraform apply -json` and parses Terraform's native NDJSON stdout stream in real time:
     - Emits typed structured events (`apply_start`, `apply_progress`, `apply_complete`, `apply_errored`, `planned_change`, `change_summary`, `diagnostic`, `outputs`) straight into `RunDO` -> Hibernated WebSockets -> Web UI live resource cards.
     - Simultaneously formats human-readable ANSI console lines from the NDJSON UI messages so both the Web UI console and Terraform CLI `STX`/`ETX` `log-read-url` stay byte-identical and rich.
7. **Hard Bounded Stream Caps at Worker / `RunnerDO` Relays:**
   - Never trust `Content-Length` from the container. Every artifact/state stream enforces the lower of endpoint and deployment limits via streaming counters (`413` on overflow) so a runaway container cannot OOM a 128 MB isolate:
     - Config tarball: `95 MiB` (zero-copy SSE-C stream to R2)
     - State file: `32 MiB` (zero-copy SSE-C stream to R2)
     - Binary `tfplan`: `64 MiB`
     - Redacted `plan.json`: `8 MiB`
     - Workdir carry archive (`tar.zst`): `95 MiB`

### 3.4 `RunnerDO` Implementation (`@cloudflare/containers` Subclass)

Each phase allocates a fresh DO instance keyed by `${phase}:${runId}` (e.g., `plan:run-01J...`, `apply:run-01J...`) so plan and apply execute in completely isolated microVMs:

```typescript
// apps/control-plane/src/do/runner-do.ts
import { Container } from "@cloudflare/containers";
import type { PhaseExecutionSpec, PhaseResult, RunnerMutationReceipt } from "@terroir/runner-port";

export class RunnerDO extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "5m";      // Safety idle timeout — MUST renew during active runs!
  enableInternet = true;  // Required for cloud provider APIs & provider registry fallback

  // Non-secret static defaults ONLY
  envVars = {
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
  };

  // CRITICAL: Do NOT override alarm() — @cloudflare/containers uses alarm() internally for sleepAfter.

  async executePhase(spec: PhaseExecutionSpec): Promise<PhaseResult> {
    this.ensureSchema();
    const claim = this.claimAttemptOnce(spec); // transactionSync, durable before dispatch
    if (!claim.fresh) return this.inspectOrRecover(claim.receipt);

    const runStub = this.ctx.exports.RunDO.getByName("run:" + spec.runId);

    // 1. Boot isolated microVM using the single lean tf-runner image & workspace instance tier
    //    (runner-daemon downloads & SHA-256/signature verifies spec.terraformVersion on startup)
    await this.startAndWaitForPorts({
      ports: 8080,
      startOptions: {
        image: "runner",
        instance: spec.instanceTier, // baseline "standard-1" (4 GiB)
        enableInternet: true,
        envVars: { ...this.envVars, RUNNER_PHASE: spec.phase },
      },
    });

    try {
      // 2. Decrypt sensitive vars JIT + exchange phase-scoped STS creds via env.OIDC_GATEWAY & mint EXECUTOR_SERVICE token
      const payload = await this.buildLoopbackPayload(spec);
      this.upsertReceipt(spec.runId, spec.phase, "dispatched");

      // 3. Invoke runner-daemon strictly via getTcpPort(8080).fetch() (supports chunked streaming)
      const tcpPort = this.ctx.container.getTcpPort(8080);
      const res = await tcpPort.fetch("http://container/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok || !res.body) {
        throw new Error(`runner-daemon HTTP ${res.status}`);
      }

      // 4. Consume NDJSON stream: redact -> push chunks to RunDO -> renewActivityTimeout()
      const result = await this.consumeNdjsonStream(spec, res.body, runStub, async () => {
        await this.renewActivityTimeout();
      });

      this.upsertReceipt(
        spec.runId,
        spec.phase,
        result.succeeded ? "completed" : "failed",
        result.stateCommitSummary?.finalStateVersionId ?? undefined,
      );
      return result;
    } finally {
      // 5. Guaranteed microVM teardown after EVERY phase — zero cross-run state leakage
      await this.destroy();
    }
  }

  async cancelPhase(): Promise<void> {
    try {
      const tcpPort = this.ctx.container.getTcpPort(8080);
      await tcpPort.fetch("http://container/cancel", { method: "POST" });
    } catch {
      // Container may already have exited
    }
  }

  async forceDestroy(): Promise<RunnerMutationReceipt | null> {
    const receipt = this.readReceipt();
    try {
      await this.cancelPhase();
    } finally {
      await this.destroy(); // Hard SIGKILL microVM
    }
    if (receipt) {
      this.upsertReceipt(receipt.runId, receipt.phase, "canceled", receipt.stateCommitReceiptId);
    }
    return this.readReceipt();
  }
}
```

**Workdir Carry Between Isolated Phase Containers:** Because `plan:run-*` is destroyed before `apply:run-*` boots, if a plan produces changes, `runner-daemon` packs the scrubbed working directory (excluding `.terraform/providers`, `_terroir_backend_override.tf.json`, and secret files; enforcing path-traversal checks on unpack) into `workdir.tar.zst`, relays it through `RunnerDO` to R2 with native SSE-C (`ssecKey`), and `apply:run-*` restores it before running `terraform apply -json saved.tfplan`.

---

## 4. `RunWorkflow` (`WorkflowEntrypoint`) End-to-End Orchestration

### 4.1 Run Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> plan_queued: Speculative bypass OR FIFO lock acquired
    pending --> canceled: Canceled in queue
    plan_queued --> planning: RunnerDO(plan) starts
    planning --> planned: Plan has changes & !auto_apply & !speculative\n(plan.status held "running" until is_confirmable=true)
    planning --> planned_and_finished: Speculative OR !hasChanges
    planning --> apply_queued: auto_apply=true & hasChanges
    planning --> errored: TF exit != 0 / timeout
    planned --> confirmed: step.waitForEvent("run_decision" -> confirm)
    planned --> discarded: discard OR 7d approval timeout
    planned --> canceled: graceful cancel
    confirmed --> apply_queued
    apply_queued --> applying: RunnerDO(apply) starts (retries: limit 0)
    applying --> applied: Apply exit 0 + WorkspaceDO at-most-once state commit
    applying --> errored: Apply exit != 0 (partial state staged if any)
    planning --> force_canceled: 4-phase Force-Cancel
    applying --> force_canceled: 4-phase Force-Cancel
    planned_and_finished --> [*]
    applied --> [*]
    errored --> [*]
    discarded --> [*]
    canceled --> [*]
    force_canceled --> [*]
```

### 4.2 Deterministic Workflow Step Sequence

```typescript
// apps/control-plane/src/workflows/run-workflow.ts
import {
  WorkflowEntrypoint,
  WorkflowEvent,
  WorkflowStep,
  NonRetryableError,
} from "cloudflare:workers";

export interface RunWorkflowParams {
  runId: string;
  workspaceId: string;
  projectId: string;
  configurationVersionId: string;
  isSpeculative: boolean;
  isDestroy: boolean;
  planOnly: boolean;
  autoApply: boolean;
  savePlan: boolean;
  triggerSource: "cli" | "ci_oidc" | "ui" | "trigger" | "schedule";
  /** Optional informational CI metadata recorded on the Run (no control-plane GitHub callbacks; GitHub Actions posts PR comments & Check Runs natively via GITHUB_TOKEN) */
  ciContext?: { repoFullName: string; commitSha: string; prNumber?: number };
}

export interface RunDecisionEvent {
  action: "confirm" | "discard" | "cancel";
  actorId: string;
  comment?: string;
}

export class RunWorkflow extends WorkflowEntrypoint<Env, RunWorkflowParams> {
  async run(event: WorkflowEvent<RunWorkflowParams>, step: WorkflowStep): Promise<void> {
    const p = event.payload;
    const wsStub = this.ctx.exports.WorkspaceDO.getByName("workspace:" + p.workspaceId);
    const runStub = this.ctx.exports.RunDO.getByName("run:" + p.runId);

    // STEP 1: FIFO Workspace Queue / Speculative Concurrency Bypass
    if (!p.isSpeculative && !p.planOnly && !p.savePlan) {
      const queueRes = await step.do("acquire-workspace-queue", async () => {
        return wsStub.enqueueOrAcquireRun({
          runId: p.runId,
          workflowInstanceId: event.instanceId,
        });
      });

      if (!queueRes.granted) {
        // Recheck durable grant on timeout. Retire abandoned rows on terminal exit.
        const turn = await waitForLiveTurnOrCancel(step, wsStub, p);
        if (turn.payload.action === "cancel") {
          await this.finalizeAll(step, wsStub, runStub, p, "canceled");
          return;
        }
      }
    }

    try {
      // STEP 2: Deterministic Merged Variable Resolution (metadata/refs only — NO decrypted secrets in Workflow state!)
      const resolvedContext = await step.do("resolve-variables-and-context", async () => {
        const wsSnapshot = await wsStub.getExecutionSnapshot(p.runId);
        // Precedence: Global VarSet < Project VarSet < Workspace VarSet < Workspace Vars < Run CLI -var
        // (Variable sets with `priority: true` override non-priority workspace variables per TFC rules)
        const varSetIds = wsSnapshot.orderedVariableSetIds;
        const setVarLists = await Promise.all(
          varSetIds.map((id) => this.ctx.exports.VariableSetDO.getByName("varset:" + id).listVariableRefs()),
        );
        const mergedVariableRefs = mergeVariablesWithPrecedence(
          setVarLists,
          wsSnapshot.workspaceVariableRefs,
          wsSnapshot.cliRunVariableRefs,
        );
        return { wsSnapshot, mergedVariableRefs };
      });

      // STEP 3: Plan Phase (Container execution via RunnerProvider port)
      await step.do("mark-plan-starting", async () => {
        await runStub.transitionStatus("planning");
      });

      const planResult = await step.do(
        "plan",
        {
          // Retry at most once ONLY on transient container infra failure before TF starts
          retries: { limit: 1, delay: "5 seconds", backoff: "exponential" },
          timeout: "60 minutes",
        },
        async () => {
          const runner = createRunnerProvider(this.ctx, this.env);
          const res = await runner.startPhase(buildPlanSpec(p, resolvedContext));
          if (res.terminationReason === "canceled") return res;
          if (!res.succeeded && !provenPrestartFailure(res)) {
            throw new NonRetryableError(`Terraform plan failed (exit ${res.exitCode})`);
          }
          if (!res.succeeded) {
            throw new Error(`Transient runner failure: ${res.terminationReason}`);
          }
          return res;
        },
      );

      if (planResult.terminationReason === "canceled") return this.finalizeAll(step, wsStub, runStub, p, "canceled", { planResult });

      // STEP 4: Persist Plan Summary + Archive Confirmation
      await step.do("record-plan-outcome", async () => {
        // NOTE: RunDO keeps plan.status="running" until Step 5 arms approval OR finalizes!
        await runStub.recordPlanResult(planResult);
      });

      // Short-circuit: Speculative, plan-only, or zero changes (unless allowEmptyApply)
      const needsApply =
        !p.isSpeculative &&
        !p.planOnly &&
        (planResult.hasChanges || resolvedContext.wsSnapshot.cliOptions.allowEmptyApply);

      if (!needsApply) {
        await this.finalizeAll(step, wsStub, runStub, p, "planned_and_finished", {
          planResult,
        });
        return;
      }

      // Saved plan (`terraform plan -out`): park & release queue until explicitly applied
      if (p.savePlan) {
        await step.do("park-saved-plan", async () => {
          await wsStub.parkSavedPlan(
            p.runId,
            resolvedContext.wsSnapshot.currentStateRef?.lineage ?? null,
            resolvedContext.wsSnapshot.currentStateRef?.serial ?? 0,
          );
        });
      }

      // STEP 5: Human Approval Gate (skipped only when autoApply === true)
      if (p.savePlan || !p.autoApply) {
        // Arm approval checkpoint BEFORE releasing plan.status="finished" to CLI (prevents race!)
        await step.do("arm-approval-checkpoint", async () => {
          await runStub.armApprovalCheckpoint();
        });

        let decision: RunDecisionEvent;
        try {
          // Event type strictly [a-zA-Z0-9_-] ("run_decision"); zero compute billed while waiting
          const evt = await step.waitForEvent<RunDecisionEvent>("wait-for-run-decision", {
            type: "run_decision",
            timeout: "7 days",
          });
          decision = evt.payload;
        } catch {
          await this.finalizeAll(step, wsStub, runStub, p, "discarded", { planResult });
          return;
        }

        if (decision.action !== "confirm") {
          const terminal = decision.action === "discard" ? "discarded" : "canceled";
          await this.finalizeAll(step, wsStub, runStub, p, terminal, { planResult });
          return;
        }
      }

      // STEP 6: Apply Phase — STRICT retries: { limit: 0 } (NEVER auto-retry infrastructure mutations!)
      if (p.savePlan) await requeueAndWaitForLiveTurn(step, wsStub, p);
      await step.do("prepare-apply", async () => {
        // Verify saved plan is not stale against current WorkspaceDO state lineage/serial
        await wsStub.assertCurrentGrantAndPins(p.runId);
        await runStub.transitionStatus("applying");
      });

      const applyResult = await step.do(
        "apply",
        {
          retries: { limit: 0 },
          timeout: "120 minutes",
        },
        async () => {
          const runner = createRunnerProvider(this.ctx, this.env);
          const res = await runner.startPhase(buildApplySpec(p, resolvedContext, planResult));
          if (res.terminationReason === "canceled") return res;
          if (!res.succeeded) {
            throw new NonRetryableError(`Terraform apply failed (exit ${res.exitCode})`);
          }
          return res;
        },
      );

      if (applyResult.terminationReason === "canceled") return this.finalizeAll(step, wsStub, runStub, p, "canceled", { applyResult });

      // STEP 7: Post-Apply Finalization, Unlock, Downstream Run Triggers (state-delta guarded) & Audit
      // (Zero RepoDO/GitHub callbacks — GitHub Actions reads /api/v2/plans/:id/json-output & posts PR comments/Checks natively using GITHUB_TOKEN)
      await this.finalizeAll(step, wsStub, runStub, p, "applied", {
        planResult,
        applyResult,
      });
    } catch (err) {
      await this.finalizeAll(step, wsStub, runStub, p, "errored", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async finalizeAll(
    step: WorkflowStep,
    wsStub: DurableObjectStub<WorkspaceDO>,
    runStub: DurableObjectStub<RunDO>,
    p: RunWorkflowParams,
    finalStatus: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await step.do(`finalize-${finalStatus}`, async () => {
      // 1. Finalize RunDO state & close any open streams with ETX
      await runStub.finalize(finalStatus, details);

      // 2. Pause on uncertain mutation (09). Otherwise release WorkspaceDO lock & wake next queued RunWorkflow via sendEvent("queue_turn_granted")
      const releaseResult = await wsStub.releaseLockAndAdvanceQueue(p.runId, finalStatus, details);

      // 3. Downstream Run Triggers: fire ONLY on successful apply WITH actual state delta (serial/md5 change)
      if (
        finalStatus === "applied" &&
        releaseResult.stateDelta === true &&
        releaseResult.downstreamWorkspaceIds.length > 0
      ) {
        await Promise.all(
          releaseResult.downstreamWorkspaceIds.map((targetWsId) =>
            this.ctx.exports.WorkspaceDO.getByName("workspace:" + targetWsId).enqueueTriggeredRun({
              sourceWorkspaceId: p.workspaceId,
              sourceRunId: p.runId,
            }),
          ),
        );
      }

      // 4. Append immutable audit event to AuditSinkDO (flushed to R2 JSONL — NEVER D1)
      await this.ctx.exports.AuditSinkDO.getByName("audit-sink:shard-0").append({
        eventType: `run.${finalStatus}`,
        runId: p.runId,
        workspaceId: p.workspaceId,
        timestamp: Date.now(),
        metadata: { triggerSource: p.triggerSource, stateDelta: releaseResult.stateDelta },
      });
    });
  }
}
```

### 4.3 Mid-Apply Checkpoints & At-Most-Once State Commit in `WorkspaceDO`

Because stock `terraform apply` inside the container talks directly to our Worker -> `WorkspaceDO` via its native **`backend "http"`** (`POST /internal/tf-http-backend/v1/workspaces/:wsId/state?ID=<lockId>`), **every mid-apply incremental state checkpoint AND the final apply state write** follow the same strongly consistent, zero-copy path:

1. **Scoped Phase Guard.** Validate HTTP Basic credentials against the live executor receipt, workspace, fence, phase and expiration.
2. **Zero-Copy Immutable R2 Write (Native SSE-C):** Worker tees the incoming raw `.tfstate` JSON stream (bounded `<= 32 MiB`) to compute MD5/SHA-256 + extract `(lineage, serial, outputs)` while streaming **zero-copy** to an immutable write-once R2 key using **R2 native SSE-C** (`env.STATE_BUCKET.put(key, stream, { ssecKey, onlyIf: { etagDoesNotMatch: "*" } })` with `ssecKey` from Cloudflare Secrets Store — raw `.tfstate` JSON, zero custom `TFC1` framing).
3. **Synchronous `WorkspaceDO.transactionSync()` Commit:**
   - **Idempotency:** Deduplicates retries by `(runId, lineage, serial, md5)` so a Terraform HTTP retry after a transient 5xx never double-commits or errors out.
   - **Lock & Monotonicity Fence:** Verifies `workspace.locked_by_run_id === runId`, `lineage === current_lineage` (or empty workspace), and `serial > current_serial`.
   - **Real-Time Progress & Audit:** Advances `workspace.current_serial` and `workspace.current_state_version_id`, pushes real-time serial & lock progress immediately to **`OrgHubDO` -> TanStack DB**, and appends an immutable `state.checkpoint_committed` audit event to **`AuditSinkDO` -> R2**.
4. **Crash / Interruption Resilience & Refused-State Staging:**
   - A hard kill may leave mutations newer than the last durable state. Mark this outcome uncertain and follow [09](09-implementation-contracts.md) before advancing the queue.
   - If a state `POST` is ever refused (e.g., lock mismatch or serial regression during manual/local recovery), the Worker still preserves the raw `.tfstate` JSON under an isolated SSE-C R2 key and records it in `WorkspaceDO`'s `refused_state_staging` table for operator inspection & reconciliation (Wireframe #04).
5. **Exact State-Delta Qualification for Run Triggers:** When `WorkspaceDO.releaseLockAndAdvanceQueue(runId, "applied")` runs in Step 7, it compares `run_initial_serial / run_initial_md5` against `current_serial / current_md5` to compute `stateDelta: boolean` authoritatively — firing downstream Run Triggers ONLY when state actually changed.

---

## 5. Explicit Force-Cancel Orchestration

In Cloudflare Workflows, calling `workflowInstance.terminate()` kills the instance immediately **without running `catch` or `finally` blocks**. Relying solely on `terminate()` would leak a running Terraform container and deadlock the workspace lock permanently.

### Cancel vs. Force-Cancel Decision Matrix

| Action | When Allowed | Mechanism | Lock & Cleanup Path |
| :--- | :--- | :--- | :--- |
| **Graceful Cancel** (`POST /runs/:id/actions/cancel`) | Run is `pending`, `plan_queued`, `planning`, `planned`, or `applying` | If waiting in queue/approval: `workflow.sendEvent("queue_turn_granted" \| "run_decision", { action: "cancel" })`. If running in Container: `RunnerDO.cancelPhase()` sends `SIGINT` to `terraform` (allowing Terraform to flush partial state cleanly). | `RunWorkflow` catches graceful exit and runs `finalizeAll("canceled")` normally. |
| **Force-Cancel** (`POST /runs/:id/actions/force-cancel`) | Run is stuck or operator invokes admin force-cancel (requires Workspace Admin RBAC) | **Explicit 4-Phase Orchestration** executed by the Control-Plane API handler (idempotent & retriable). | Explicitly kills Container, terminates Workflow, releases/stages `WorkspaceDO`, and finalizes `RunDO`. |

### 4-Phase Force-Cancel Sequence

```mermaid
sequenceDiagram
    actor Admin as Workspace Admin
    participant API as Control-Plane API<br/>(/runs/:id/actions/force-cancel)
    participant RUNNER as RunnerDO<br/>(active phase)
    participant WF as RunWorkflow Instance
    participant WSDO as WorkspaceDO
    participant RUNDO as RunDO
    participant AUD as AuditSinkDO

    Admin->>API: POST /api/v2/runs/:id/actions/force-cancel { comment }
    Note over API: Phase 1 — Kill Container First
    API->>RUNNER: forceDestroy() [SIGINT -> SIGKILL microVM, return receipt]
    RUNNER-->>API: RunnerMutationReceipt (incl. stagedPartialStateR2Key if any)

    Note over API: Phase 2 — Terminate Workflow
    API->>WF: instance.terminate()
    WF-->>API: terminated (prevents any future step execution)

    Note over API: Phase 3 — Release Lock & Stage Recovery State
    API->>WSDO: forceReleaseAndStage(runId, actor, reason, receipt)
    WSDO->>WSDO: transactionSync(): stage partial state if present, release lock, advance FIFO queue
    WSDO-->>API: nextQueuedRun woken via sendEvent

    Note over API: Phase 4 — Finalize RunDO, Flush Logs, Notify & Audit
    API->>RUNDO: finalizeForceCancel(actor, reason)
    RUNDO->>RUNDO: Append force-cancel banner + ETX (0x03), flush .log.blk + .idx to R2
    API->>AUD: append({ type: "run.force_canceled", actor, runId, reason })
    API-->>Admin: 202 Accepted
```

**Ordering Invariant:** `RunnerDO.forceDestroy()` MUST execute **before** `WorkspaceDO.forceReleaseAndStage()`. Killing the container first guarantees that a force-canceled apply cannot race to commit stale cloud mutations or state writes after the workspace lock has been handed to the next queued run.

---

## 6. `DriftWorkflow` & Scheduled Runs

### 6.1 Native Cloudflare Workflow Schedules

`DriftWorkflow` uses native Cloudflare Workflow `schedules` declared directly in `cloudflare.config.ts`:

```typescript
// cloudflare.config.ts (excerpt)
DriftSchedulerWorkflow: exports.workflow({
  name: `terroir-drift-scheduler${suffix}`,
  schedules: isProd ? ["*/15 * * * *"] : undefined,
}),
DriftCheckWorkflow: exports.workflow({
  name: `terroir-drift-check${suffix}`,
  concurrency: { limit: 25 }, // Protects container quota from drift storms
}),
```

1. Every 15 minutes, `DriftSchedulerWorkflow` queries D1 via `env.DB.withSession("first-unconstrained")` for workspaces where `assessments_enabled = 1 AND drift_auto_paused = 0 AND next_drift_check_at <= now` (plus any workspaces with due non-drift cron schedules).
2. For each due workspace, it asks WorkspaceDO to claim the due slot once and project the next tick and fans out via `ctx.exports.DriftCheckWorkflow.createBatch(...)`.
3. **Non-Blocking Check Execution:** `DriftCheckWorkflow` checks `WorkspaceDO.canStartDriftCheck()`.
   - If a mutating run currently holds the workspace lock, the drift check **defers** cleanly (never competing for the write lock and never computing false-positive drift against an in-progress apply!).
   - Otherwise, it runs **`terraform plan -refresh-only -json`** inside an ephemeral `RunnerDO("drift:<runId>")` against the workspace's latest committed state and the **latest committed Configuration Version tarball already saved in R2 (`ARTIFACTS_BUCKET`)** — requiring **zero GitHub credentials, zero GitHub App tokens, and zero git clones**, and without acquiring a destructive write lock.
4. **Scheduled Normal Runs:** Workspaces can also attach cron schedules for standard runs (`plan` + optional explicit per-schedule `auto_apply`, subject to RBAC/branch policy), which enqueue normal `RunWorkflow` instances through `WorkspaceDO`'s FIFO queue.

### 6.2 Terrakube-Informed Drift Status Invariants

Authoritative drift state lives inside `WorkspaceDO` SQLite (`drift_status`, `drift_first_seen_at`, `drift_last_checked_at`, `drift_add`, `drift_change`, `drift_destroy`, `drift_consecutive_failures`, `drift_auto_paused`, `current_assessment_result_id`) and is synced asynchronously to D1/OrgHubDO for the org-wide Drift Dashboard:

| Drift Invariant | Exact Enforcement Rule in `WorkspaceDO` |
| :--- | :--- |
| **1. Allowed Status Enum** | `healthy \| drifted \| errored \| unknown`. |
| **2. Non-Destroy Qualification** | Only completed non-destroy drift checks (`-refresh-only`) or plain non-destroy plan-only checks update `drift_status`. Destroy plans NEVER modify drift health. |
| **3. Failure Preservation Invariant** | A failed drift check (`exitCode === 1` / infra error) **NEVER** clears or overwrites an existing `drifted` status! If prior status was `drifted`, it stays `drifted` while recording `last_error_msg` and incrementing `drift_consecutive_failures`. If prior status was `unknown` or `healthy`, it transitions to `errored`. |
| **4. Clean / Drifted Transitions** | On successful check with `0` changes: set `drift_status = "healthy"`, clear `drift_first_seen_at`, reset `drift_consecutive_failures = 0`. On successful check with changes: set `drift_status = "drifted"`, preserve `drift_first_seen_at` if already set (else `now`), store redacted drifted resource list + `assessment_result_id`, reset `drift_consecutive_failures = 0`. |
| **5. Auto-Pause Circuit Breaker** | When `drift_consecutive_failures >= drift_max_failures` (default **`5`**), `WorkspaceDO` sets `drift_auto_paused = 1`, halts future scheduled checks, broadcasts an immediate alert banner to `OrgHubDO` (Drift Dashboard, Wireframe #06), and logs an audit entry to `AuditSinkDO`. An operator must explicitly click **Resume Schedule** after fixing the root cause. |

---

## 7. Unified `RunDO` Streaming Pipeline + R2 Byte-Range Archive

Terraform plans on large workspaces routinely emit **50,000+ lines** (10–40 MiB) of ANSI output alongside structured JSON UI messages. Putting logs into D1 or TanStack DB relational sync would destroy latency and hit database caps. Instead, **`RunDO`** acts as the single hot streaming fan-out actor per run, flushing completed logs to **R2** in a **random-access indexed block format**.

### 7.1 End-to-End Streaming Data Flow

```mermaid
flowchart LR
    CTR["containers/tf-runner<br/>terraform plan/apply -json stdout<br/>(apply_start · apply_progress · apply_complete · change_summary)"] -->|"NDJSON + ANSI over<br/>getTcpPort(8080)"| RNR["RunnerDO<br/>Scrub Secrets + Chunk (4-32 KiB)<br/>+ renewActivityTimeout()"]
    RNR -->|"RPC appendChunks() +<br/>appendStructuredEvents()"| RUNDO["RunDO (SQLite)<br/>log_chunks + structured_events"]
    RUNDO -->|"Hibernated WebSocket<br/>?phase=plan&afterSeq=N"| UI["Web UI Console &<br/>Live Resource Progress"]
    RUNDO -->|"GET /signed/.../logs<br/>?offset=&limit= (STX/ETX)"| CLI["Terraform CLI (go-tfe)"]
    RUNDO -->|"On Phase Complete:<br/>Flush + Verify SHA-256 + GC SQLite"| R2["Cloudflare R2<br/>*.log.blk (64 KiB gzipped frames)<br/>*.idx (line -> byte range table)"]
    R2 -->|"HTTP Range Read<br/>(<15 ms virtualized scroll)"| UI
    R2 -->|"Seamless Offset Read"| CLI
```

### 7.2 `RunDO` SQLite Schema

```sql
-- RunDO SQLite schema (one DO instance per run-*)
CREATE TABLE IF NOT EXISTS run_state (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  apply_id TEXT NOT NULL,
  config_version_id TEXT NOT NULL,
  status TEXT NOT NULL,                      -- pending | plan_queued | planning | planned | ...
  plan_status TEXT NOT NULL,                 -- pending | queued | running | finished | errored | canceled
  apply_status TEXT NOT NULL,                -- pending | queued | running | finished | errored | canceled
  is_confirmable INTEGER NOT NULL DEFAULT 0, -- Confirmation checkpoint barrier flag
  plan_done INTEGER NOT NULL DEFAULT 0,
  apply_done INTEGER NOT NULL DEFAULT 0,
  plan_byte_length INTEGER NOT NULL DEFAULT 0,
  apply_byte_length INTEGER NOT NULL DEFAULT 0,
  plan_line_count INTEGER NOT NULL DEFAULT 0,
  apply_line_count INTEGER NOT NULL DEFAULT 0,
  plan_r2_block_key TEXT,
  plan_r2_index_key TEXT,
  apply_r2_block_key TEXT,
  apply_r2_index_key TEXT,
  plan_completed_at INTEGER,
  apply_completed_at INTEGER,
  updated_at INTEGER NOT NULL
);

-- Hot streaming chunks (deleted immediately after R2 archive + SHA-256 verification!)
CREATE TABLE IF NOT EXISTS log_chunks (
  phase TEXT NOT NULL,          -- 'plan' | 'apply' | 'drift'
  seq INTEGER NOT NULL,         -- Strictly monotonic per phase, starting at 1
  byte_offset INTEGER NOT NULL, -- Exact raw byte offset BEFORE STX/preamble framing
  byte_length INTEGER NOT NULL, -- 4 KiB – 32 KiB (far below DO SQLite's 8 MB row cap)
  line_start INTEGER NOT NULL,  -- 0-indexed starting line number
  line_count INTEGER NOT NULL,
  payload BLOB NOT NULL,        -- Scrubbed UTF-8/ANSI bytes
  PRIMARY KEY (phase, seq)
);
CREATE INDEX IF NOT EXISTS idx_log_chunks_offset ON log_chunks(phase, byte_offset);

-- Compact structured UI events parsed directly from stock `terraform plan/apply -json` NDJSON stdout
CREATE TABLE IF NOT EXISTS structured_events (
  phase TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,     -- 'planned_change' | 'apply_start' | 'apply_progress' | 'apply_complete' | 'apply_errored' | 'change_summary' | 'diagnostic' | 'outputs'
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (phase, seq)
);
```

### 7.3 Hibernated WebSocket Protocol (Web UI) with Slow-Viewer Isolation

Browser consoles connect to `GET /ws/runs/:runId/logs?phase=plan&afterSeq=0` (authenticated via Access JWT + Workspace Read RBAC before upgrading into `RunDO`):

1. **WebSocket Hibernation API:** `RunDO` calls `this.ctx.acceptWebSocket(serverWs)` and stores compact viewer state via `ws.serializeAttachment({ viewerId, phase, lastSentSeq, queuedBytes })` (well under the `16 KB` attachment limit). Idle viewers waiting on a human approval gate consume zero DO duration charges.
2. **Gap-Free Replay Ordering (Terrakube Pattern):**
   - Step A: Attach the viewer socket to the live phase fan-out map **first**, buffering incoming live frames in memory for this connection.
   - Step B: Snapshot `highWaterSeq = SELECT COALESCE(MAX(seq), 0) FROM log_chunks WHERE phase = ?`.
   - Step C: If `phase` is already archived to R2 (`log_chunks` pruned), immediately emit `{ type: "gap", reason: "archived", archiveUrl: "/api/v1/runs/:runId/logs/:phase/range", totalLines }` and `{ type: "end", reason: "complete" }`.
   - Step D: Replay SQLite rows where `seq > afterSeq AND seq <= highWaterSeq`.
   - Step E: Drain live buffer, deduplicating any `seq <= highWaterSeq`.
3. **Slow-Viewer Overflow Isolation:**
   - Each live viewer enforces a strict **`1 MiB` (`1_048_576` bytes)** outbound queue ceiling.
   - If a stalled browser tab exceeds `1 MiB` of unacknowledged/queued frames, `RunDO` immediately sends `{ type: "end", reason: "overflow", resumeAfterSeq: lastSentSeq }`, closes that socket with code `1013` (Try Again Later), and removes it from the fan-out map. The client automatically reconnects with `?afterSeq=<resumeAfterSeq>` — guaranteeing one slow tab NEVER backpressures `RunnerDO` ingestion or other viewers.
4. **Control Frame Types:**
   - `chunk`: `{ type: "chunk", phase, seq, byteOffset, lineStart, lineCount, data: string }`
   - `structured`: `{ type: "structured", phase, seq, event }` (drives live `+add / ~chg / -del` badges without parsing ANSI in React)
   - `gap`: `{ type: "gap", reason: "archived" | "trimmed", archiveUrl, firstAvailableSeq, totalLines }`
   - `end`: `{ type: "end", reason: "complete" | "overflow" | "rotate", totalBytes, totalLines, archiveUrl }` (`rotate` emitted gracefully at 30 minutes with jittered client reconnect).

### 7.4 Seamless CLI `STX`/`ETX` Byte-Offset Framing (`go-tfe` Polling)

When Terraform CLI polls `GET /signed/{sig}.{exp}/(plans|applies)/:id/logs?offset=X&limit=Y`:

- **Virtual Byte Layout:**
  - **Plan stream:** `[0x02 (STX)] || [raw plan bytes 0..N-1] || [0x03 (ETX) iff plan_done && is_confirmable_or_terminal]`
  - **Apply stream:** `[0x02 (STX)] || [APPLY_LOG_PREAMBLE (3 lines)] || [raw apply bytes 0..M-1] || [0x03 (ETX) iff apply_done]`
- **Hot vs. Cold Seamless Handoff:**
  - While `log_chunks` is hot in `RunDO` SQLite, `RunDO.readLogSlice(phase, offset, limit)` translates virtual offset `X` past `STX` + preamble and reads exact byte slices via `idx_log_chunks_offset`.
  - Once archived to R2, the exact same byte layout is reconstructed from the R2 block archive (`STX` + preamble + decompressed blocks + `ETX`), so an in-flight `go-tfe` poll straddling the hot-to-cold transition sees **zero duplicate or missing bytes**.

### 7.5 Cold R2 Random-Access Archive (`.log.blk` + `.idx`) & SQLite GC

A single monolithic `.gz` file cannot be byte-ranged for virtualized 50,000+ line UI scrolling without decompressing the entire log on every scroll. On phase completion, `RunDO` streams `log_chunks` into two immutable R2 objects:

1. **Framed Gzipped Block File (`runs/<workspaceId>/<runId>/<phase>.log.blk`):**
   - Concatenation of independently gzipped frames (`CompressionStream("gzip")`), each spanning **500 lines** (or `64 KiB` uncompressed, whichever comes first).
   - Because concatenated gzip members are valid RFC 1952 gzip streams, streaming the entire `.log.blk` object with `Content-Encoding: gzip` works natively for full log downloads AND CLI `STX`/`ETX` reads!
2. **Compact Line-Offset Index (`runs/<workspaceId>/<runId>/<phase>.idx`):**
   - Compact JSON/binary array of block descriptors (~10 KB for a 50,000-line log):
     ```typescript
     export interface LogBlockIndex {
       readonly version: 1;
       readonly totalLines: number;
       readonly totalRawBytes: number;
       readonly rawSha256: string;
       readonly blocks: readonly {
         readonly lineStart: number;
         readonly lineCount: number;
         readonly rawOffset: number;
         readonly rawLength: number;
         readonly compressedOffset: number;
         readonly compressedLength: number;
       }[];
     }
     ```
3. **O(1) Virtualized UI Range Reads (`GET /api/v1/runs/:runId/logs/:phase/range?startLine=24000&count=200`):**
   - Worker fetches `.idx` (edge-cached, immutable), binary-searches `startLine` to locate the 1–2 covering blocks, issues a single **`env.ARTIFACTS_BUCKET.get(blockKey, { range: { offset: compressedOffset, length: compressedLength } })`**, decompresses only those ~64 KiB via `DecompressionStream("gzip")`, and returns lines `24000..24199` in `<15 ms` with `<1 MiB` isolate memory.
4. **Immediate SQLite Garbage Collection:**
   - Only **after** both `.log.blk` and `.idx` are durably committed to R2 and verified against the running SHA-256 digest does `RunDO` persist `plan_r2_block_key` / `plan_r2_index_key` and execute `DELETE FROM log_chunks WHERE phase = ?`. This keeps every `RunDO` SQLite footprint under a few kilobytes permanently.

---

## 8. Operational Guardrails & Testing Matrix

| Risk / Failure Mode | Guardrail Enforced | Verification Test |
| :--- | :--- | :--- |
| **Workflow step `>1 MiB` payload limit** | Plans, logs, workdirs, and state blobs go strictly to R2; `step.do` returns compact `PhaseResult` (`<4 KB`). | Tier 1 unit test asserting serialized `PhaseResult` size on 50,000-line synthetic log. |
| **Double-applying cloud infrastructure** | `step.do("apply", { retries: { limit: 0 } })` + `RunnerDO` mutation receipt + `WorkspaceDO` idempotent `receipt_id` CAS. | Tier 1 `workerd` test simulating apply failure & retry refusal + receipt adoption. |
| **Long apply killed by Container `sleepAfter`** | Container daemon emits 15s heartbeats -> `RunnerDO` calls `renewActivityTimeout()` on every chunk/heartbeat. | Tier 2 slow-apply fixture (`terraform_data` + sleep > `sleepAfter`) verifying zero premature kills. |
| **Force-cancel deadlocking workspace** | 4-phase Force-Cancel (`RunnerDO.forceDestroy` -> `workflow.terminate` -> `WorkspaceDO.forceReleaseAndStage` -> `RunDO.finalizeForceCancel`). | Tier 2 interrupted-apply E2E test verifying lock release, partial state staging, and next queued run wakeup. |
| **Secret leakage into Workflow state or logs** | Decrypted sensitive vars & STS creds never cross Workflow step returns; raw Cloudflare OIDC JWTs never leave `terroir-oidc-gateway`; creds/refresh URI delivered JIT over loopback POST; dual-layer redaction in daemon + `RunnerDO`. | Tier 1 redaction fuzz suite + Tier 2 gateway STS credential exchange & loopback refresh E2E asserting zero raw OIDC JWTs enter the container and zero STS tokens/secrets appear in R2 logs. |
| **Slow browser tab stalling live log stream** | Per-viewer `1 MiB` queue cap in `RunDO` emitting `{ type: "end", reason: "overflow", resumeAfterSeq }`. | Tier 1 `RunDO` WebSocket backpressure test with stalled + fast concurrent viewers. |
| **Runaway failing drift schedules** | Terrakube drift invariants + auto-pause circuit breaker at 5 consecutive failures. | Tier 1 `WorkspaceDO` drift state machine test verifying failure preservation and auto-pause at N=5. |

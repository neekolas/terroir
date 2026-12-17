# Core User Flows & Information Architecture (v1.0)

This document maps the web UI navigation architecture, URL structure, and end-to-end user flows that bridge the 1.0 PRD ([prd-1.0.md](./prd-1.0.md)), the interactive HTML/Tailwind wireframes ([wireframes/index.html](./wireframes/index.html)), and the engineering design documents.

---

## 1. Web UI Information Architecture & Route Map

All routes run under TanStack Start with persistent left navigation, top breadcrumb + live sync indicator, and global `⌘K` Command Palette.

**Organization Sidebar Navigation:** The Organization section in the left sidebar exposes six focused destinations: `General` (simple `Local Bootstrap` vs `Cutover` status), `Projects & Permissions` (labeled `Permissions` without Tier 1/2/3 jargon), `OIDC` (Managed OIDC Issuer URL + provider configs only; no self-hosted JWKS, mint-rate, custody, or rotation metrics), `API Tokens`, `Audit Log`, and `GitHub` (GitHub Actions OIDC trust rules + recent token exchange / CI run log — see [08-github-actions-and-inbound-oidc.md](../architecture/08-github-actions-and-inbound-oidc.md)). **CLI Login** (`/oauth/authorize`) is a standalone consent screen (never in the sidebar), and **Break-Glass R2 recovery** is strictly an operator CLI/runbook procedure (never exposed in the Web UI).

| Section | Route | Primary Screen / Wireframe | Key Real-Time Data (TanStack DB / `RunDO`) |
| --- | --- | --- | --- |
| **Workspaces** | `/` & `/workspaces` | [01-overview-workspaces.html](./wireframes/01-overview-workspaces.html) | `projects`, `workspaces`, `runs` (latest), `driftStatus`, `locks` |
| **Workspace Detail** | `/projects/:project/workspaces/:workspace` | [02-workspace-overview.html](./wireframes/02-workspace-overview.html) | Workspace metadata, lock owner, drift health, outputs, run triggers DAG, Settings **GitHub Actions OIDC Callers** card (workspace + inherited project rules, `+ Allow Caller`, dry-run **Test OIDC Claims** simulator) |
| **Run Detail & Console** | `/runs/:runId` | [03-run-detail-streaming.html](./wireframes/03-run-detail-streaming.html) | Run state machine (`OrgHubDO`) + live streaming ANSI/JSON logs (`RunDO` / R2) |
| **State & Recovery** | `/workspaces/:workspace/state` | [04-state-versions-recovery.html](./wireframes/04-state-versions-recovery.html) | State versions (`serial`, `lineage`), server-redacted diff, non-destructive rollback, refused-state staging *(break-glass is CLI/runbook-only)* |
| **Variables & Sets** | `/workspaces/:workspace/variables` & `/variable-sets` | [05-variables-and-sets.html](./wireframes/05-variables-and-sets.html) | Merged precedence view, write-only sensitive vars, Global/Project/Workspace sets |
| **Drift & Schedules** | `/drift` | [06-drift-and-schedules.html](./wireframes/06-drift-and-schedules.html) | Org-wide drift health, drifted resource list, Workflow cron schedules, auto-pause alerts |
| **Org -> General** | `/settings/general` | [09-github-vcs-and-bootstrap.html](./wireframes/09-github-vcs-and-bootstrap.html) | Organization metadata & simple `Local Bootstrap` vs `Cutover` status *(no Break-Glass UI)* |
| **Org -> Projects & Permissions** | `/settings/permissions` | [07-rbac-teams-projects.html](./wireframes/07-rbac-teams-projects.html) | Cloudflare Access group mappings, `Permissions` grants across projects/workspaces (no Tier 1/2/3 jargon), effective access inspector |
| **Org -> OIDC / API Tokens / Audit Log** | `/settings/oidc`, `/settings/tokens`, `/settings/audit` | [08-oidc-security-keys.html](./wireframes/08-oidc-security-keys.html) | Managed OIDC Issuer URL (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`) + AWS/GCP/Anthropic/OpenAI/Custom provider configs (no self-hosted JWKS, mint-rate/custody/rotation metrics; KEK rotation deferred to v1.1), User/Team/Org API tokens, R2 Audit Log |
| **Org -> GitHub** | `/settings/github` | [09-github-vcs-and-bootstrap.html](./wireframes/09-github-vcs-and-bootstrap.html) | GitHub Actions OIDC trust rules (`github_oidc_trust_rules`) + recent token exchange & CI run log (`timestamp`, `repo/ref`, `matched rule`, `workspace`, `triggered run`, `status`, `latency`) |
| **CLI OAuth Login** *(Standalone)* | `/oauth/authorize` | [10-cli-login-device-auth.html](./wireframes/10-cli-login-device-auth.html) | Standalone PKCE consent screen (not in sidebar): Cloudflare Access identity + loopback redirect |

---

## 2. Core User Flows

### Flow 1: Day-0 Bootstrap, Backend Cutover & Break-Glass Recovery

```mermaid
flowchart LR
    A["1. cf CLI login & API token"] --> B["2. Local terraform apply<br/>(bootstrap repo, local state)"]
    B --> C["3. Provisions Cloudflare infra:<br/>Workers, D1, R2, Secrets Store KEK,<br/>Access, Containers, bootstrap workspace"]
    C --> D["4. Flip backend.tf to cloud {}<br/>terraform init -migrate-state"]
    D --> E["5. Self-Hosted GitOps<br/>PR -> Speculative Plan -> Merge -> Apply"]
    E -.->|"Lockout / Access misconfig"| F["Break-Glass CLI:<br/>Decrypt state from R2 w/ KEK<br/>-> Local repair apply"]
    F -.-> E
```

### Flow 2: `terraform login` (Cloudflare Access SSO + OAuth2 PKCE)

```mermaid
sequenceDiagram
    actor Dev as Developer CLI (tf >1.17)
    participant Browser as Browser
    participant Access as Cloudflare Access
    participant Worker as Control Plane Worker
    participant D1 as D1 (Tokens & Audit)

    Dev->>Worker: GET /.well-known/terraform.json (Access Bypass)
    Worker-->>Dev: login.v1 { authz: /oauth/authorize, token: /oauth/token, ports }
    Dev->>Browser: Open /oauth/authorize?code_challenge=...&redirect_uri=http://127.0.0.1:PORT/login
    Browser->>Access: Authenticate via Org IdP (SSO / MFA)
    Access->>Worker: Forward with Cf-Access-Jwt-Assertion header
    Worker->>Worker: Verify Access JWT against cdn-cgi/access/certs
    Worker-->>Browser: Render CLI Consent Screen (Wireframe #10)
    Browser->>Worker: POST /oauth/authorize (Approve)
    Worker->>D1: Store short-lived PKCE auth code (60s TTL)
    Worker-->>Browser: 302 Redirect -> http://127.0.0.1:PORT/login?code=...&state=...
    Dev->>Worker: POST /oauth/token (code + code_verifier, Access Bypass)
    Worker->>D1: Verify PKCE SHA-256, mint User API Token (store SHA-256 hash), audit log
    Worker-->>Dev: { access_token: "tfc_u_..." }
```

### Flow 3: GitHub Actions Inbound OIDC -> PR Speculative Plan -> Merge -> Approval / Auto-Apply

*(Full specification: [08-github-actions-and-inbound-oidc.md](../architecture/08-github-actions-and-inbound-oidc.md))*

```mermaid
sequenceDiagram
    actor Dev as Developer
    participant GHA as GitHub Actions<br/>(actions/terroir-run)
    participant Worker as Control Plane Worker<br/>(/api/v1/ci & /api/v2/*)
    participant WSDO as WorkspaceDO
    participant WF as RunWorkflow
    participant Runner as Cloudflare Container
    participant RunDO as RunDO
    participant UI as Web UI (TanStack DB)

    Dev->>GHA: Open / Push PR #482 (native GHA paths: filter)
    GHA->>Worker: POST /api/v1/ci/token-exchange (GitHub OIDC RS256 JWT)
    Worker->>Worker: Verify JWT against GitHub JWKS + match D1 github_oidc_trust_rules
    Worker-->>GHA: 200 OK { token: "tfc_ci_...", expires_in: 900 }
    GHA->>Worker: POST /api/v2/workspaces/:id/configuration-versions + PUT tarball (Bearer tfc_ci_)
    GHA->>Worker: POST /api/v2/runs (speculative=true, Bearer tfc_ci_)
    Worker->>WSDO: Enqueue Speculative Run (bypasses write lock)
    WSDO-->>UI: Push run delta via OrgHubDO WebSocket
    Worker->>WF: Start RunWorkflow(speculative=true)
    WF->>Runner: Start Phase (Plan) w/ decrypted vars + Gateway-exchanged STS creds (plan phase; no raw OIDC JWT)
    Runner->>RunDO: Stream chunked plan output
    RunDO-->>UI: Live ANSI/JSON console stream
    Runner-->>WF: Plan complete (+3 ~2 -1), flush logs & JSON plan to R2
    GHA->>Worker: GET /api/v2/plans/:id/json-output (Bearer tfc_ci_)
    GHA->>GHA: Post native GitHub Check Run & upsert PR summary comment (using GITHUB_TOKEN)
    Dev->>GHA: Merge PR #482 to main
    GHA->>Worker: POST /api/v1/ci/token-exchange -> tfc_ci_ -> upload Config Version + POST /api/v2/runs
    Worker->>WSDO: Enqueue Mutating Run (acquires FIFO workspace lock)
    WF->>Runner: Execute Plan Phase -> Save encrypted plan binary to R2
    alt Auto-Apply Disabled
        WF->>WF: step.waitForEvent("run_decision") [zero idle compute]
        UI->>Worker: Approver clicks "Confirm & Apply" (RBAC verified)
        Worker->>WF: sendEvent("run_decision", { action: "confirm" })
    else Auto-Apply Enabled & Changes Present
        WF->>WF: Auto-advance to Apply Phase
    end
    WF->>Runner: Start Phase (Apply) w/ saved plan + Gateway-exchanged STS creds & refresh URI (apply phase; no raw OIDC JWT)
    Runner->>WSDO: Commit encrypted state to R2 -> transactionSync(serial+1)
    WSDO->>WSDO: Release lock + evaluate downstream Run Triggers (if state delta)
    WSDO-->>UI: Push applied state + trigger child workspace runs
```

### Flow 4: Scheduled Drift Detection & Remediation

```mermaid
flowchart TD
    S["Cloudflare Workflow Cron Schedule<br/>(per-workspace interval)"] --> Q["Enqueue refresh-only Drift Check<br/>(non-blocking, no write lock)"]
    Q --> R["Ephemeral Container:<br/>terraform plan -refresh-only -json"]
    R --> C{"Exit / Drift Result?"}
    C -->|"No changes"| H["Mark workspace Healthy<br/>Reset consecutive_failures = 0"]
    C -->|"Changes detected"| D["Mark workspace Drifted<br/>Store redacted drifted resource list<br/>Push live alert to Drift Dashboard"]
    C -->|"Error"| E["Preserve prior Drift state<br/>Increment consecutive_failures"]
    E --> P{"failures >= threshold?"}
    P -->|"Yes"| PAUSE["Auto-pause schedule + alert Admin"]
    P -->|"No"| NEXT["Retry on next schedule tick"]
    D --> REM["Operator clicks 'Queue Remediation Run'<br/>-> Standard Plan -> Approval -> Apply"]
```

### Flow 5: State Lock Contention, Interrupted Run & Non-Destructive Rollback

```mermaid
flowchart TD
    INC["Interrupted Apply or Refused State Write"] --> STAGE["WorkspaceDO stages refused/partial state<br/>(encrypted in R2) + preserves Lock"]
    STAGE --> INSPECT["Operator opens State & Recovery Screen<br/>(Wireframe #04)"]
    INSPECT --> CHOICE{"Operator Action<br/>(requires manage_state_rollback)"}
    CHOICE -->|"Inspect Diff"| DIFF["View Server-Computed Redacted Diff<br/>between Serial #N and #N-1"]
    CHOICE -->|"Force Unlock"| UNLOCK["Audited Force-Unlock in WorkspaceDO<br/>(with required reason)"]
    CHOICE -->|"Rollback"| ROLL["Non-Destructive Rollback to Serial #K<br/>Writes new R2 blob + commits Serial #(N+1)<br/>Original history preserved + Audit Log entry"]
```

---

## 3. Wireframe Index & Interactive Prototype

Open [docs/product/wireframes/index.html](./wireframes/index.html) in any browser to explore the complete clickable prototype (no build step required):

- **Shared Shell & Controls:** Persistent left navigation, `⌘K` Command Palette, Dark/Light theme toggle, live sync latency indicator, and interactive modals/drawers on every screen.
- **10 Core Product Screens:**
  1. [01-overview-workspaces.html](./wireframes/01-overview-workspaces.html) — Workspaces & Projects Overview
  2. [02-workspace-overview.html](./wireframes/02-workspace-overview.html) — Workspace Detail, Outputs, Lock & Run Triggers DAG
  3. [03-run-detail-streaming.html](./wireframes/03-run-detail-streaming.html) — Run Detail, Live Streaming Log Console & Approval Gate
  4. [04-state-versions-recovery.html](./wireframes/04-state-versions-recovery.html) — State Versions, Redacted Diff & Rollback Recovery
  5. [05-variables-and-sets.html](./wireframes/05-variables-and-sets.html) — Variables, Precedence Inspector & Variable Sets
  6. [06-drift-and-schedules.html](./wireframes/06-drift-and-schedules.html) — Drift Detection Dashboard & Workflow Schedules
  7. [07-rbac-teams-projects.html](./wireframes/07-rbac-teams-projects.html) — Projects, Teams & Permissions (`Projects & Permissions`, no Tier 1/2/3 jargon)
  8. [08-oidc-security-keys.html](./wireframes/08-oidc-security-keys.html) — OIDC (Managed Issuer URL + Provider Configs), API Tokens & Audit Log *(KEK rotation deferred to v1.1)*
  9. [09-github-vcs-and-bootstrap.html](./wireframes/09-github-vcs-and-bootstrap.html) — Organization `General` (`Local Bootstrap` vs `Cutover` status) & `GitHub` (OIDC Trust Rules + Recent Exchange / CI Run Log)
  10. [10-cli-login-device-auth.html](./wireframes/10-cli-login-device-auth.html) — Standalone `terraform login` PKCE Authorization Flow *(not in sidebar)*

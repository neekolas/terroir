# 05 — Authentication, permissions, workload identity and audit

A caller, a queued run and a running Terraform process have different credentials. To decide whether an operation may proceed, identify **who made the request, which resource it targets and which grant must still be live**. Check again when moving from a request to a phase or releasing protected data.

This chapter maps the implementation. [Chapter 09](09-implementation-contracts.md) sets the rules to preserve. [Chapter 10](10-state-machines.md) covers transitions and replay. See the [stock client contract](12-terraform-client-contract.md) for Terraform 1.17.3 and [chapter 07](07-bootstrap-and-terraform-module.md) for installation. The [compatibility page](../../apps/docs/src/content/docs/reference/compatibility.md) lists which hosted Access, GitHub and cloud provider checks are complete.

## 1. Authorities

| Decision | Authority | Evidence |
| --- | --- | --- |
| Authenticate a browser or CLI consent | Access and the active organization membership | Signed application assertion, bound subject, configured owner email |
| Authenticate a machine request | Route-specific verifier | Live bearer, single-use code, signed path or phase proof |
| Admit a run | Current workspace policy and caller permissions | Configuration, creator, workspace generation and, for CI, verified job identity and rule revision |
| Execute one phase | Run and workspace actors | Matching receipt, admission, phase, pins and token hash |
| Issue cloud credentials | Private gateway plus control-plane authorization | Live receipt, pinned activation epoch, deployed manifest and recorded expiry |
| Recover state outside the service | Operator under an external write fence | Escrowed seed, bucket access, authenticated chain and independently known head |

**Restrict who can change running code.** Terraform providers and configurations can read the inputs available during planning. Merged bootstrap code can read provider credentials in state before anyone approves apply. Legacy installations include a Cloudflare write token there. Protect the merge branch, release credentials and key escrow separately. A person who can deploy the control plane also controls the code that reads state and authorizes the gateway.

## 2. Identity and directory storage

### 2.1 Why D1 and resource actors share the work

A permission check joins a member, teams, group bindings, project grants and the workspace’s current project. D1 holds these related rows together. This avoids routing every authorization through one organization actor or calling an actor per team. The workspace still serializes state writes, locks and execution grants. A directory permission cannot advance the state head on its own.

### 2.2 Primary reads and bookmarks

[Request middleware](../../apps/control-plane/src/index.ts), [identity lookup](../../apps/control-plane/src/identity/credentials.ts) and [grant resolution](../../apps/control-plane/src/identity/authorization.ts) start D1 sessions with `first-primary`. The resolver revalidates the principal and batches membership, project, workspace and sharing queries. It computes visible resources from the resulting permissions. Handlers check resource-specific conditions too.

A session bookmark gives a lower bound on the writes a reader has observed. Another administrator can revoke a permission after that point. The GitHub exchange may return `X-Terroir-D1-Bookmark`, but authorization works without a client echo or a bookmark cookie. Do not replace primary checks with a cached permission set. A D1 read and a later actor write are separate operations. Long uploads and delayed starts need their own commit or dispatch checks.

### 2.3 D1 schema

The [initial schema](../../apps/control-plane/migrations/0001_initial.sql) stores users, delegated roles, team relationships, grants, token hashes, OAuth codes, GitHub trust and replay records, and day-zero revocations. Triggers revoke gateway grants and delete the direct GitHub trust rules of a workspace when it moves to another project. D1 holds neither cloud session credentials nor the audit archive.

The [control plane](../../apps/control-plane/src/artifacts.ts) uses the Secrets Store seed to unwrap per-object R2 customer keys. The [X-Wing envelope](../../packages/crypto/src/index.ts) binds the bucket, object key and expected content. A bucket reader also needs the key material to recover state. A trusted run can read decrypted state through the backend without receiving R2 credentials or keys. Restrict both kinds of access.

## 3. Cloudflare Access

### 3.1 Protected and bypassed paths

The [installer](../../apps/docs/src/content/docs/start/install.md) protects the hostname with a self-hosted Access application. Its initial policy admits only the configured owner through a single identity provider. Add an email domain only if every eligible address may join.

Run [`check-login`](../../apps/docs/src/content/docs/start/login.md) to check the Zero Trust team and provider. Terroir uses a one-time PIN only if it is the sole option or the operator selects it explicitly. We recommend MFA. New installations leave MFA to Access or the identity provider by default. To require an MFA claim, use `--mfa required` with a provider that reports MFA. Existing installations with no `mfa` field in `terroir.json` still require that claim.

Use these exact machine exceptions. A Bypass policy skips the interactive login step. The Worker still applies the check in the last column.

| Path | Access | Application behavior |
| --- | --- | --- |
| UI, assets, `/oauth/authorize`, `/api/internal/*`, `/ws/*` | Allow | Access gates static assets. Consent, APIs and socket upgrades verify the assertion. Browser mutations and upgrades require the configured origin. |
| `/mcp` | Allow, by a second application with Managed OAuth | The assertion of that application, then the [agent policy](13-agents.md). The console refuses this assertion. |
| `/.well-known/terraform.json`, `/api/v2/ping` | Bypass | Public discovery and version metadata only. Ping falls under the v2 rule. |
| `/oauth/token` | Bypass | Authorization code and PKCE verifier |
| `/api/v2/*`, `/api/v1/admin/*` | Bypass | Bearer identity, route and target grants, except public ping |
| `/api/v1/ci/token-exchange` | Bypass | Signed GitHub proof, workspace policy and replay guard |
| `/signed/*` | Bypass | Authenticated method, path and deadline, then live principal and resource check |
| `/internal/tf-http-backend/*` | Bypass | HTTP Basic over TLS with the active phase credential |
| `/internal/tf-credentials/*` | Bypass | Phase bearer, run ID and activation epoch |
| `/internal/executor/*` | Bypass | Phase bearer and runner secret, with a separate bounded recovery check |

Keep the default protection over every browser route. The [Worker configuration](../../tools/bootstrap/deploy-config.ts) sends every request to the Worker before static assets. That routing grants no Access exception. The router maps `/api/internal/v2/` and `/api/internal/admin/` to shared handlers. It selects the **credential type from the original URL**. A bearer cannot stand in for browser SSO, and an Access assertion cannot replace machine authorization. Mixed credentials fail authentication on those protected routes.

Use [hostname-based Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) for either the generated `workers.dev` hostname or a custom domain. Worker-level Access rejects WebSocket upgrades. Expose only the chosen hostname and keep preview URLs off. The OIDC gateway stays private.

### 3.2 Verifying `Cf-Access-Jwt-Assertion`

The [authentication adapter](../../apps/control-plane/src/identity/credentials.ts) passes the signed assertion to the [verifier](../../apps/control-plane/src/identity/common.ts). Identity comes from verified claims. Request email headers, cookies and runtime context are insufficient. Require RS256, a key ID, the configured team issuer and application audience, `sub`, `iat` and `exp`. Validate time bounds, reject issuance more than 30 seconds ahead, require an email and reject a supplied token type other than `app`. The verifier uses `jose` with the team’s `/cdn-cgi/access/certs`, a five-minute key cache and a 30-second refresh cooldown. Loopback fixtures are restricted to local development.

[Membership transitions](../../apps/control-plane/src/identity/lifecycle.ts) use a stable Access subject and a distinct Terroir member ID.

| From | Event | Result |
| --- | --- | --- |
| Absent | Invite by email | Invited, with no bound subject |
| Absent or invited | First valid Access sign-in | Active, with normalized email and bound subject. Access can admit a new member without an invitation. |
| Active | Sign in with a different subject for the same email, or a different email for a bound subject | Reject the mismatched identity |
| Active | Owner changes delegated role in the browser | `member` or `admin`. Only `OWNER_EMAIL` identifies the owner. |
| Active or invited | Authorized removal | Disable, clear direct memberships and stored groups, reset role and delete user tokens, pending codes and the [agent policy](13-agents.md) together. The owner cannot be removed. |
| Disabled | Access sign-in | Deny until explicitly re-invited |
| Disabled | Re-invite | Allocate a new member ID, retain any previous subject binding and start as a member. Keep the signed-time floor, clear old group data and accept a current assertion for the new identity. Old tokens and queued identities stay revoked. |

The [team directory](../../apps/control-plane/src/identity/teams.ts) distinguishes direct assignments from signed `custom.groups` or `groups`. Newer assertions replace the stored groups. A missing list on a newer assertion clears old memberships. Group access expires with the assertion that supplied it, even for a longer-lived CLI token. Removing a direct assignment leaves a matching group grant intact. For immediate removal, change the binding or disable the member. Public team relationships report direct assignments so Terraform can reconcile them. The browser reports direct, group or both.

## 4. `terraform login`

### 4.1 Discovery

[Discovery](../../apps/control-plane/src/index.ts) advertises `login.v1` with client `terraform-cli`, grant `authz_code`, ports 10000–10010, `/oauth/authorize` and `/oauth/token`. The [consent handler](../../apps/control-plane/src/identity/oauth.ts) accepts the Terraform callback `http://localhost:<port>/login` within that range. The installer uses a distinct `http://127.0.0.1:<port>/install` callback in the same range. Terraform may listen on IPv4 loopback while sending this literal hostname.

### 4.2 Consent (`/oauth/authorize`)

1. The CLI generates a verifier and opaque state. Require `response_type=code`, `S256`, a 43-character challenge, nonempty state up to 512 characters, unique parameters and the exact callback.
2. The browser signs in through Access. Consent names the installation host and the account, and distinguishes the Terraform and Terroir CLIs. Only the Terraform owner login can administer team and organization tokens. A ten-minute HMAC binds the user, deadline and original query.
3. Recheck the assertion, origin and form proof on submission. Return the original state and the installation origin as `iss` ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)) to the callback. The installer refuses a missing or different `iss` before it redeems the code. Stock Terraform ignores it, so the host on the consent page is its only check. Cancellation returns `access_denied`. Approval writes a 60-second code hash conditional on an active user.

### 4.3 Token exchange (`POST /oauth/token`)

The CLI submits a form with `grant_type=authorization_code`, the same redirect, code and verifier. Accept the public client via Basic with an empty secret or the form’s `client_id`. Reject conflicting identities, nonempty secrets, repeated fields and Access assertions.

`issued → consumed` is a single-use transition. The successful batch checks the live code and member, inserts one user token and deletes the code. A well-formed but wrong verifier or redirect consumes the code. A concurrent redemption cannot mint a second token. Expiry, failed redemption or a lost success response requires a fresh login. Terraform receives a 90-day bearer. The Terroir installer checks for a verified owner and keeps its one-hour bearer in process memory. Neither receives a refresh token. Group access may end sooner. Sign in through Access again to supply fresh groups.

## 5. Principals, credential lifetimes and revocation

### 5.1 Token format & prefix partitioning

The [credential adapter](../../apps/control-plane/src/identity/credentials.ts) recognizes seven bearer families. The prefix selects a verifier. Capabilities depend on the verified subject and current grants.

| Prefix | Principal and allowed use | Expiry and invalidation |
| --- | --- | --- |
| `tfc_u_` | User. Inherits active role, direct teams and valid group grants. | Personal tokens default to the 90-day maximum. Terraform login lasts 90 days. Installer login lasts up to one hour. Deletion or member removal revokes access. |
| `tfc_t_` | One team. Uses that team’s flags and grants independently of the person who created it. | Defaults to two calendar years. Named tokens coexist. Replacing the unnamed singleton, deleting a token or deleting the team revokes the corresponding bearer. |
| `tfc_o_` | Organization automation. Administrative access to ordinary resources and team management. Excludes owner, audit and token administration privileges. | Defaults to two calendar years. One singleton. Replacement or deletion revokes the previous token. |
| `tfc_ci_` | Verified workflow job. Restricted to allowed v2 operations in one workspace. | 60–900 seconds. New proof required for a new bearer. A disabled, superseded or deleted trust rule invalidates the grant. |
| `tfc_boot_` | Legacy installation. Initial provisioning with the `owner` capability but no `plan`, `queue`, `apply` or `tokens` capability. | Two hours maximum. A recorded revocation permanently blocks that hash. Expiration alone does not establish cutover. |
| `tfc_mgmt_` | One admitted bootstrap phase. Provider reads for plan and allowlisted administration for apply. | Phase timeout plus five minutes at most. Requires a live receipt and is deleted at phase end. |
| `tfc_exec_` | One workspace, run, phase and receipt. Backend, approved output reads, runner relay and cloud refresh each have separate checks. | Dispatch timeout plus five minutes at most. Closing admission ends ordinary access earlier. The next phase requires a new credential. |

For database tokens, the wire value is `<prefix><id suffix>.<secret>`. The server generates a 16-character ID suffix and a 32-byte random secret encoded as 43 base64url characters. Look up `api_tokens.id` with the `at-` prefix, check kind and expiry and compare `SHA-256(full bearer)` with `hash` using the timing-safe comparison. Only the legacy installer supplies the day-zero hash and deadline as Worker secrets. Executor hashes live in workspace admission, outside the token table.

### 5.2 Token issuance and rotation

- [Token endpoints](../../apps/control-plane/src/identity/tokens.ts) return plaintext once on creation. Later reads return metadata. `last_used` writes are throttled to about once per five minutes. An inventory timestamp cannot establish whether a token is still usable.
- Only a browser session can create a personal token through the user endpoint, for its own user. CLI authorization is a separate consent flow. A user can list and revoke their own tokens. An owner can also delete another user’s token by ID. An organization admin can list and delete the owner’s personal tokens from a browser session.
- Creating or revoking team and organization credentials requires `tokens`. An organization admin’s browser session can also list and revoke them, but never create or replace one. An owner’s browser has it. A personal owner token needs `manage-tokens=true` at creation. Owner Terraform login includes it after consent. The Terroir installer login omits it. For a bootstrap apply the owner must also delegate the permission at [approval](../../apps/docs/src/content/docs/runs/approvals.md). The server rechecks both grants at dispatch. A retry needs a fresh approval. The provider can persist generated secrets in Terraform state.
- A singleton replacement deletes the old row and inserts the new one in one batch. On a lost response, inspect the inventory and rotate deliberately. Repeating a creation can invalidate a working credential.

For new [team](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/team-tokens) and [organization](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/organization-tokens) tokens, omitting `expired-at` or sending `null` selects the two-year default. The [issuance query](../../apps/control-plane/src/identity/lifecycle.ts) uses the UTC creation time. February 29 advances to March 1 in a non-leap year. Explicit timestamps must be future RFC 3339 instants. Terroir stores whole seconds. An expired token stays visible for cleanup and fails authentication. Rotate older credentials with no expiry to adopt the default.

The provider replaces tokens to change expiry. It uses `/api/v2/teams/:id/authentication-token` and `/api/v2/organizations/:org/authentication-token` for singletons. Named team tokens use the plural `authentication-tokens` collection for creation and `/api/v2/authentication-tokens/:id` for read and deletion. The latter also accepts personal token IDs. Duplicate team descriptions fail without replacing either token. Audit-trail token selectors are unsupported.

For user-issued credentials, `relationships.created-by.data` identifies the issuing user. Bootstrap management records the issuing run privately and returns a null creator relationship. Older service tokens with no creator record also return null. A bootstrap plan can read team and organization token metadata for provider refresh.

### 5.3 Signed transfers

A [signed path](../../apps/control-plane/src/signed.ts) carries an encrypted principal. AES-GCM binds the configured origin, HTTP method, resource path and absolute deadline. The query is reserved for client parameters such as log offsets. Incidental Authorization headers have no authority here. Treat the complete path as a secret. The receiver verifies the path and current principal, then checks the resource, permissions and any upload reservation.

| Transfer | Upper bound |
| --- | --- |
| State and plan JSON download redirects | 60 seconds |
| Configuration and state upload | Remaining reservation, up to 15 minutes |
| Signed HTTP log stream | Three hours, or up to 25 hours for an unfinished apply with a longer timeout. Subject to current identity, permissions and log retention. |

### 5.4 Bootstrap and executor phases

The verified owner starts the [initial remote run](10-state-machines.md#installation-and-upgrade) against the empty reserved workspace. Bind management credentials to the authorized configuration, live run and receipt. Exclude token creation during setup. Require committed state and a published recovery marker before normal operations. Only legacy deployments need day-zero revocation and migration. Never infer a new setup grant from an absent or interrupted state upload.

The [bootstrap defaults](../../apps/control-plane/src/directory/input.ts) disable speculative plans, auto-apply and unattended automation for `platform-bootstrap`. A trusted merge can [queue a normal plan](../../infra/bootstrap/modules/terroir-github-oidc/main.tf). The GitHub job posts the outcome and run link, then exits. Only an owner acting as a user may approve the exact bootstrap plan, discard it or authorize its recovery retry. Authorized self-approval is allowed. A pending decision expires after seven days by default, configurable from one to 30 days.

[Dispatch](../../apps/control-plane/src/runs/dispatch.ts) rechecks workspace policy, authorization and saved pins. [RunDO](../../apps/control-plane/src/runs/actor.ts) generates a fresh executor token, binds its hash to a [workspace receipt](../../apps/control-plane/src/state/admission.ts), then issues separate bootstrap management credentials if eligible. Plan lasts up to 60 minutes. Apply defaults to 120 minutes and is configurable from one to 1,440. The five-minute credential margin permits shutdown work. It does not extend the execution deadline.

| Credential path | Plan | Apply |
| --- | --- | --- |
| [HTTP backend](../../apps/control-plane/src/state/backend.ts) | Read the pinned head. Use `TF_HTTP_USERNAME=run` and the executor token as `TF_HTTP_PASSWORD`. | Read the current head and checkpoint under the current lock and receipt. Use POST for lock and state writes, DELETE for unlock. |
| [Runner relay](../../apps/control-plane/src/runner.ts) | The daemon supplies an additional secret for preflight, configuration, logs and plan artifacts. | Fetch the pinned plan and provider lock. During shutdown the original proof can stage recovery bytes under a bounded permit. Staging cannot publish a new state head. |
| [Bootstrap management](../../apps/control-plane/src/identity/credentials.ts) | GET or HEAD on the provider allowlist, including metadata needed for refresh. | Owner-approved changes to allowed projects, workspaces, teams, memberships, access, variables, triggers, schedules and trust. Team and organization token changes require separate consent. No user-token minting, gateway activation or run approval. |

The [runner](../../containers/tf-runner/src/phase.ts) writes host-specific credentials under its disposable home. It supplies `TF_VAR_management_token` to an ephemeral, sensitive Terraform input only for bootstrap. The HTTP backend keeps its own executor credential. Legacy bootstrap state also holds a longer-lived Cloudflare infrastructure token. Keep the separate Worker deployment token outside the runner. See [credential lifetimes](07-bootstrap-and-terraform-module.md#23-credential-lifetimes).

## 6. Permissions

### 6.1 Who can administer what

[Authorization](../../apps/control-plane/src/identity/authorization.ts) checks that the requested workspace exists and belongs to the referenced project. CI, executor, management and day-zero identities have distinct rules. An owner has the full administrative set. The bootstrap workspace rejects ordinary team, organization-token and delegated admin access.

Elsewhere, an organization admin can manage projects, workspaces and teams and read audit history. Only the owner’s browser may assign an organization role. The role is stored in D1. Assigning a team preset cannot promote a member to organization admin. Deleting a team with a live token or a group mapping requires an owner, initial provisioning authority or an approved bootstrap apply.

### 6.2 Presets and capabilities

[Grant input](../../apps/control-plane/src/identity/grants.ts) and the [resolver](../../packages/rbac/src/index.ts) share these workspace effects. The resolver is the authoritative list of capabilities. Project grants also determine access to the project itself.

| Preset | Applicable scope | Effective access |
| --- | --- | --- |
| `read` | Project or workspace | Workspace metadata, runs, variable reads, outputs and **raw state reads** |
| `plan` | Workspace | Read plus speculative planning |
| `write` | Project or workspace | Read, plan, queue, apply, variable writes, locking and state writes from local execution |
| `maintain` | Project | Write on inherited workspaces plus settings, project updates and workspace creation |
| `admin` | Project or workspace | Administrative capabilities at the target, including access management. Moving a workspace requires this grant on both projects. |
| `custom` | Project or workspace | Set runs, variables, state and locking separately. Project grants can also control creation, deletion, settings, team access and variable sets. The API stores `workspace-access.move` for stock clients, but it gives no right. |

**State writes.** `state-versions=write` covers saving state from local execution, together with `runs=apply`, and restoring a version or adopting a staged one, together with admin. In a workspace with remote execution, runs save state and only organization admins can upload it directly. This includes `terraform import`, `terraform state mv`, `rm` and `push`, and moving existing state into the workspace. A refused upload keeps the caller's lock, because a local apply may already have changed resources. Someone who may change the execution mode and apply runs can still save state after switching the workspace to local execution. They can already run any code in it.

For example, a reviewer who should see runs without raw state needs a custom grant with `runs=read`, `state-versions=none` and `variables=none`. Use `read-outputs` only when the reviewer may see sensitive output details too. An API read of a sensitive variable hides its value. A plan or raw state can still expose secrets.

### 6.3 Deterministic resolution algorithm

1. Load every effective team for the subject. A team token selects only its team.
2. Add organization flags such as `read-workspaces` or `manage-projects` for the relevant resource type.
3. For each team, add its project grant unless its workspace grant sets `override-project=true`. Add the workspace grant. Union the results across teams. An override suppresses only that team’s inherited project grant. Rights on the project alone cannot change a variable set that reaches the workspace. Adding an override does not undo earlier changes to those sets.
4. Moving a workspace requires `admin` from the source project and on the destination project. An override on the workspace removes that team's authority to move it. A team with both `manage-projects` and `manage-workspaces` qualifies. Re-evaluate membership and cloud grants after the move.
5. A new or changed project grant must not add a capability that its author lacks on the project, on any of its ordinary workspaces or on a workspace added later. Reducing a grant is always allowed. Workspace grants need no comparison, because only a workspace admin can write them. Saving one with `override-project=true` also requires `manage-access` on the project. Removing the override or the grant does not.

For example, replacing one team’s project write grant with a custom read-only workspace grant still permits apply if a second team supplies write. Inspect both direct and inherited memberships before reducing access.

**Output sharing.** An ordinary producer can share globally, within its project or with named consumers. The [output handler](../../apps/control-plane/src/state/resources.ts) rechecks authorization and the current head. An approved consumer executor can retrieve every current output, including sensitive values through individual detail reads. Historical output access requires state read permission. Sharing grants no state download. A regular `tfe_outputs` data source may copy secrets into consumer state. The reserved bootstrap workspace cannot publish shared outputs.

### 6.4 HTTP status codes

Missing or invalid authentication normally returns 401. The common permission guard returns 404 for an unreadable project or workspace and 403 for a denied action on a visible resource. Route-specific checks can deny earlier. For example, an invalid signed path returns 403. A stale trust editor receives 409 and must reload before deciding again.

### 6.5 Revocation and live views

- [OrgHubDO](../../apps/control-plane/src/events.ts) sends a sequence watermark and refresh notifications. The browser [resynchronizes](../../apps/web/src/sync.ts) through permission-filtered HTTP reads after a gap or reconnect. The hub revalidates the session on notification and heartbeat. It does not push entity names or individual deletion records. The [connections of agents](13-agents.md#4-events) close in the same way.
- [Run log sockets](../../apps/control-plane/src/runs/log-socket.ts) check `runs:read` independently at subscription, on heartbeat and after storage I/O before sending a protected frame. Revoked sessions close with 4003. A client can hold one unacknowledged frame of at most 64 KiB. A closed organization socket cannot serve as evidence of log revocation.
- [Continuation checks](../../apps/control-plane/src/runs/model.ts) distinguish a durable run from a new request. A browser-initiated run can outlive the assertion if the member and permissions remain active. Ordinary API-token continuations recheck the token row. The runner repeats the creator’s check directly before `terraform plan` and when it accepts the finished plan. Revoking a credential cannot retract data already delivered or undo a provider’s side effects.

For example, a CI job can hand a plan to an owner and exit. When the owner returns the next day, the job bearer has expired. [Confirmation](../../apps/control-plane/src/runs/dispatch.ts) still checks the job’s original project, rule revision and scope as well as the approver’s authority. Disabling the rule blocks approval. An authorized person can still discard the plan.

A bootstrap change may replace the very rule that queued it. Require the rule through the [final runner check](../../apps/control-plane/src/runner.ts) after initialization. At that point the run records an active management grant for its exact apply receipt. Afterward the provider uses [the approving owner's authority](../../apps/control-plane/src/runs/model.ts). Its token must still match the live workspace, phase, receipt and explicit token delegation. Stopping the run, closing its receipt, losing owner authority or expiring the credential ends that access. Updating the GitHub rule invalidates the previous CI credential immediately. This distinction lets the provider finish its own trust update and continue managing the approved resources.

## 7. Inbound GitHub proof and outbound cloud identity

**Inbound.** [Chapter 08](08-github-actions-and-inbound-oidc.md) covers workflow setup. The [exchange](../../apps/control-plane/src/identity/trust.ts) verifies GitHub’s proof and [evaluates policy](../../packages/oidc/src/index.ts) for a single workspace. Record the hashed proof ID and insert the bearer hash in one transaction. A running job must supply fresh proof to obtain another bearer. It can act on its run only when the verified admission identity still matches.

| CI scope | Additional authority beyond workspace and run metadata |
| --- | --- |
| `read` | None |
| `plan` | Upload a speculative configuration and request a plan |
| `queue` | Upload a normal configuration and queue a plan that awaits approval |
| `apply` | Both upload modes, apply or discard its own run, and read current nonsensitive outputs |

The [route allowlist](../../apps/control-plane/src/identity/credentials.ts) and [handler checks](../../apps/control-plane/src/runs.ts) both apply. CI can cancel only its own eligible run. No CI scope grants raw state, plan JSON, signed log downloads or token management. Deny queue and apply for PR contexts. Define separate plan and apply conditions per workspace. Repository administrators must protect workflow changes, refs, environments and checked-out code. The repository claim alone cannot establish that a contribution is trusted.

**Outbound.** Cloudflare issues the workload token. Terroir holds no OIDC signing key and publishes no OIDC discovery document or JWKS. Only provider session credentials reach the runner from this exchange. The raw Cloudflare JWT stays out of the runner. Inbound GitHub authorization by itself conveys no cloud role.

### 7.1 The private gateway Worker

The [gateway configuration](../../tools/bootstrap/deploy-gateway-config.ts) creates static RS256 token bindings for distinct audiences. Only the private gateway has these bindings. The [gateway entrypoint](../../apps/oidc-gateway/src/index.ts) returns 404 for HTTP. The control plane uses the `OIDC_GATEWAY` service binding. The gateway calls back to `GatewayAuthority` for live authorization.

The [generated manifest](../../infra/bootstrap/modules/terroir-workspace/gateway.tf) binds one tenant workspace ID, project ID and phase to fixed destinations. For example, `terroir:acme:Network.Core:prod:plan` represents project `Network Core`. The [AWS](../../infra/bootstrap/modules/terroir-oidc-aws/main.tf) and [GCP](../../infra/bootstrap/modules/terroir-oidc-gcp/main.tf) examples constrain issuer `https://oidc.cloudflare.com/accounts/<account-id>`, deployed gateway subject `worker:<worker-id>` and phase audience. Configure trust and least-privilege permissions in a separate IAM root. The template does not automatically combine audiences when a provider reaches a limit.

[Deployment](../../apps/docs/src/content/docs/operations/upgrade.md) and [activation](../../apps/control-plane/src/gateway/grants.ts) are separate. A Terraform apply produces a manifest. A release operator drains, revokes existing grants, deploys the gateway and verifies the [manifest digest](../../apps/oidc-gateway/build.ts). A human owner then activates a workspace and phase.

| State | Transition and guard |
| --- | --- |
| Disabled | No row. An owner requests activation against the deployed digest. Reserve a fresh epoch with a null digest. |
| Verifying | Probe every configured provider. No session leaves the gateway. Success sets the digest only if the epoch and workspace project still match. Failure removes the matching reservation. |
| Enabled | The row, project and deployed digest agree. Pin the active epochs for the run. |
| Stale | A changed digest, missing grant or project mismatch prevents issuance. Revoke before re-enabling. |
| Any activation | Revocation or a workspace move deletes the row. A late probe cannot recreate it. Returning to a former project does not restore its grant. |

### 7.2 Private exchange and refresh

1. A [loopback adapter](../../containers/tf-runner/src/credentials.ts) listens on a dynamically allocated `127.0.0.1` port for the phase. It calls `POST /internal/tf-credentials/v1/:provider` with the executor bearer, run ID and epoch. The [control plane](../../apps/control-plane/src/gateway.ts) derives the workspace, phase and receipt. Reject request bodies, query parameters and caller-selected destinations.
2. The gateway resolves the deployed entry. Before exchange, the control plane checks the live receipt, pinned epoch, project and digest. The [exchange code](../../apps/oidc-gateway/src/exchange.ts) checks issuer, audience and deployed execution on the managed binding. It uses fixed HTTPS endpoints and rejects redirects. The provider verifies the signed proof.
3. Before returning credentials, record the latest external expiry on the receipt, audit the issuance and recheck authorization. Repeat for refresh. Closing the phase or revoking the grant blocks future issuance. Already delivered credentials can remain valid through their own expiry.

| Provider | Exchange request | Runner interface |
| --- | --- | --- |
| AWS | STS `AssumeRoleWithWebIdentity` for 900 seconds | `AWS_CONTAINER_CREDENTIALS_FULL_URI` and a random `AWS_CONTAINER_AUTHORIZATION_TOKEN` |
| GCP | Workload Identity Federation through STS, then `generateAccessToken` for the target service account for 3,600 seconds | `GCE_METADATA_HOST` and the Google metadata protocol. Return a final access token with expiry. An executable subject-token source expects a different credential type. |

Live identity and refresh checks with the stock providers are still outstanding for both clouds. A mocked response or a successful activation probe cannot qualify refresh. AWS and Google Cloud are the only supported exchanges.

## 8. Append-only audit history

### 8.1 Where history lives

Mutation receipts belong beside the operation or in the [audit sink](../../apps/control-plane/src/events.ts). Keep unbounded history in the audit bucket. State and audit history are retained indefinitely. Closed-run log and plan retention is separate and defaults to 30 days.

### 8.2 Event contents

An event contains `id`, `at`, `actor`, `action`, `target` and `details`. Use a route template and bounded target for API mutations. Explicit events allowlist fields such as workspace, run, receipt, decision reason and credential expiry. Keep secrets out of reasons. Never record bearer values, signed URLs, raw claims documents, state or plan contents.

[GitHub activity](../../apps/web/src/organization.tsx) uses the same authorized pages. Exchange events record latency and, when verified and associated with a known workspace, workflow context. Planned and terminal run events identify the originating workflow separately from the person who approved or canceled the run. Their elapsed time includes approval waits. The UI resolves a rule name only for the same revision and links runs through visible workspaces.

### 8.3 Batching and archive recovery

- `intent → pending`. After authentication, middleware records an intent before a protected API mutation. Completion atomically replaces it with an outcome. A stranded intent becomes `unknown` after five minutes. Inspect the resource before repeating the operation. Run decisions use a separate durable outbox.
- **Credential exchange.** Store a neutral intent before consuming an OAuth authorization code or GitHub proof. An unavailable intent store returns 503 before redemption. Once the credential commits, return it even if audit completion fails. An unconfirmed intent can age into `unknown`. This does not authorize a second redemption.
- **Denied exchanges.** Anyone can cause these. Store the first denial with the same reason and source at once and count repeats for a minute. One further event then carries the count in `repeats`. An OAuth request without an issued code follows this path and reserves no intent. [Address limits](../../apps/control-plane/src/limits.ts) apply to both public token endpoints before anything is stored. They are approximate and count per Cloudflare location.
- `pending → sealed → archived`. Freeze the upper sequence number for a batch of up to 100 events. Write the JSON array to `audit/v1/<16-digit-segment>.json`. For replayable event IDs write deduplication receipts under `audit/receipts/v1/`. Advance the archived cursor and delete pending rows only after publication.
- A retry uses the same sealed bytes. The [artifact store](../../apps/control-plane/src/artifacts.ts) conditionally publishes wrapped keys and objects, checks content identity and rejects conflicting writes. Stable event IDs are checked against pending rows and archived receipts.

### 8.4 Reading the audit log (`GET /api/internal/audit`)

Browser users need `audit:read`, granted to the owner and organization admins. Read `{ events, next }` newest sequence first. Pass `next` unchanged as `?before=` until it is null. Each page contains at most 50 events and reads at most five archive segments. UI filters apply to that page. A page without GitHub events can still have older matches.

## 9. Operational risks

| Operational risk | Response |
| --- | --- |
| A user loses one source of authority | Check direct membership, unexpired Access groups, team flags and all grants. Removing an IdP assignment alone does not revoke an existing CLI token. Disable the member to stop user credentials. The owner cannot be disabled, so end their Access session, then have an organization admin revoke the owner’s personal tokens, followed by any team and organization tokens the owner may hold. |
| Work is queued when permissions change | Recheck the granted identity, receipt and plan pins. Deny stale decisions. A running apply must still be able to report checkpoints under its valid receipt. To stop work, cancel the run and verify termination. |
| An interrupted apply may have changed infrastructure | Fence writes, retain staged evidence and account for residual credentials. After verified stop, an ordinary workspace admin or owner may reconcile or explicitly authorize a warned retry. Bootstrap requires the owner. See [recovery transitions](10-state-machines.md#admission-and-recovery). |
| Configuration or a provider discloses secrets | Limit code authors and reviewers, protect state readers, use synthetic inputs for untrusted tests and separate plan and apply cloud permissions. Masking logs cannot constrain arbitrary code. |
| Access or control-plane lockout | Follow the [operator procedure](../../apps/docs/src/content/docs/operations/backup.md) and [offline reader](../../apps/cli/README.md). Verify the authenticated chain under an external fence. Never infer the committed head from the newest object or expose escrow through the UI. |

For changes, start with [identity histories](../../apps/control-plane/src/identity/lifecycle.test.ts), [trust properties](../../packages/oidc/src/index.test.ts) and [gateway exchange checks](../../apps/oidc-gateway/src/exchange.test.ts). [Testing](../testing.md) covers integration and hosted checks.

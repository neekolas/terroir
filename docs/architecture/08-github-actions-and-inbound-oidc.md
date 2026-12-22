# 08 — GitHub Actions and inbound OIDC

GitHub chooses a commit and starts a job. Terroir verifies the caller, admits a run and owns it through completion. The job can end while the run waits for a human. The [run and admission state machines](10-state-machines.md) govern the work after enqueue.

Start with the [caller workflow and protection checklist](../../actions/README.md), the [workspace trust module](../../infra/bootstrap/modules/terroir-github-oidc/main.tf) and [binding decisions](09-implementation-contracts.md). The two bundled actions use the same exchange. `terroir-auth` returns a short-lived token to another trusted step. `terroir-run` manages its own credential, packages the commit, submits a run and publishes a result. Neither requires a GitHub App or webhook.

## 1. Decide which code can read the workspace

**Planning executes repository code with access to its inputs.** Providers and data sources can read state, variables and credentials, then send them elsewhere. Limiting what the GitHub job can fetch from the API does not make untrusted plan code safe. See [Terraform's trust model](https://developer.hashicorp.com/terraform/cloud-docs/architectural-details/security-model).

Supply separate explicit conditions for each workspace. A setup without matching rules denies exchange. The following policies describe the [example workflow](../../actions/README.md#example-caller).

| Workflow | Repository administrator | Terroir rule | Job ends |
| --- | --- | --- | --- |
| Ordinary speculative plan | Restrict write access to trusted contributors. Skip forks. Review workflow changes | Same repository and owner IDs, PR merge ref and workflow, `pull_request`, maximum `plan` | After plan |
| Ordinary protected merge | Protect main. Require the production environment | Exact push ref and workflow, environment, maximum `queue` | After plan and link |
| Approved automatic deployment | Enable explicitly for this ordinary workspace | As above, maximum `apply` | After terminal status or deadline |
| `platform-bootstrap` | Protect merges and the environment. Leave PR access disabled | Direct workspace, exact push ref and workflow, maximum `queue` | After plan and link. An org owner confirms in Terroir |

The base repository claim alone cannot distinguish a fork. The bundled actions require matching head and base repository names and IDs for PRs. A workflow author with an eligible identity can call the exchange directly. Enforce protections in GitHub and constrain the rule itself. Review the [branch and environment examples](../../actions/examples/protections.tf) and [CODEOWNERS](../../actions/examples/CODEOWNERS). Use separate synthetic infrastructure for untrusted code.

The generated bootstrap workspace disables speculative runs, automatic apply and destroy. An approved merge can expose credentials in bootstrap state to planning code. Legacy installations include a Cloudflare infrastructure token. Owner approval gates Terroir's apply. Protect the earlier merge accordingly. The [management credential](07-bootstrap-and-terraform-module.md#23-credential-lifetimes) belongs to a run phase and never goes to the Actions job.

## 2. Exchange a GitHub proof

### 2.1 HTTP boundary

The action requests a fresh GitHub OIDC JWT with the exact Terroir HTTPS origin as its audience. Send JSON to `POST /api/v1/ci/token-exchange` without a bearer token or Access assertion. Cloudflare Access bypasses only [the machine routes](09-implementation-contracts.md). Browser sessions use a different path and identity.

```json
{
  "jwt": "<fresh GitHub proof>",
  "organization": "acme",
  "workspace": "network",
  "permission": "plan",
  "ttl_seconds": 300
}
```

The [verifier](../../apps/control-plane/src/identity/common.ts) checks an RS256 signature with a key ID against GitHub's public JWKS, issuer `https://token.actions.githubusercontent.com`, exact audience, nonempty subject, issuance and expiration. GitHub proofs have a 30-second clock tolerance and a maximum signed lifetime of 900 seconds. The key cache lasts five minutes with a 30-second reload cooldown. Only a local development origin may supply a loopback test issuer key set.

The [exchange](../../apps/control-plane/src/identity/trust.ts) also requires the actor, commit SHA, run ID, attempt and unique token identifier. It resolves the workspace by name and looks up its current project. See [GitHub's claim definitions](https://docs.github.com/en/actions/reference/security/oidc). A simulation accepts example claims and evaluates policy only. A successful simulation cannot prove signature validity or mint a token.

### 2.2 Policy selection

The [evaluator](../../packages/oidc/src/index.ts) serves both the simulator and real exchange. It uses these steps in order.

1. Check the required claims, event, requested permission and lifetime. Reject unknown events. The caller's `workflow_ref` must belong to the repository.
2. Require an enabled rule, matching scope, allowed event, immutable repository and owner IDs, repository pattern, workflow pattern, ref pattern and any specified environment. Match `job_workflow_ref` when present, otherwise `workflow_ref`. Select a reviewed reusable workflow by its exact SHA. Only `*` is special. Matching is case-sensitive.
3. Prefer a direct workspace rule over a project rule, then an environment condition, exact workflow and exact ref, in that order. An equal rank at the top denies exchange. A narrower winning rule cannot fall through to a broader grant.
4. Cap PRs, PR refs and merge queues at speculative planning, including `pull_request_target` and `merge_group`. Bootstrap additionally requires a push, explicit workspace, literal workflow and ref, and a queue-only request and ceiling.
5. Check the requested capability against the winner. Set the lifetime to the smaller of the request and configured limit. Both are integers from 60 to 900 seconds, default 900.

The bundled actions support `pull_request`, `push` and `workflow_dispatch`. They require a protected `refs/heads/main` push for queue or apply. By default the pushed commit must still be the newest on `main`, checked before the exchange, before the run is created and before an automatic approval. The caller can [allow outdated commits](../../actions/README.md#outdated-commits). The exchange itself doesn't compare commits, so a job that calls it without these actions needs its own check. The server also recognizes `schedule`, `pull_request_target` and `merge_group` in explicitly constructed policies. The [Terraform inputs](../../infra/bootstrap/modules/terroir-github-oidc/main.tf) require a main push and an environment for tenant queue and apply rules. Administrators remain responsible for the conditions on manually created rules.

### 2.3 Capabilities

| Requested permission | What the credential grants within the bound workspace |
| --- | --- |
| `read` | Scoped organization, project, workspace, configuration metadata, runs and phase metadata |
| `plan` | Read plus speculative upload and plan |
| `queue` | Read plus normal upload and queue. No speculative plan, confirmation or destroy |
| `apply` | Read, plan, queue, confirmation, discard, policy-permitted destroy and current non-sensitive outputs |

`plan` and `queue` are independent. The API checks [route eligibility](../../apps/control-plane/src/identity/credentials.ts) and [capabilities](../../packages/rbac/src/index.ts) separately. A CI caller can cancel only its own run with the corresponding permission. All CI grants exclude raw state, raw plan JSON, configuration downloads, raw logs and sensitive output details. The action reads the plan resource for counts. A trusted person can follow the link to inspect the full run under their own permissions.

### 2.4 Storage, renewal and revocation

In the [identity tables](../../apps/control-plane/migrations/0001_initial.sql), a single primary transaction consumes the hash of the proof's `jti` and stores the new bearer hash and admission metadata. A duplicate proof cannot mint another bearer. Replay entries survive through proof expiry plus 60 seconds. Expired rows are eligible for cleanup during exchange.

Record an audit intent before the transaction. A lost database reply leaves the intent open. Return 503 and require a fresh proof. Do not classify it as a replay merely because the JTI now exists. The missing reply could have acknowledged the original mint. Only an acknowledged transaction with no new token proves a duplicate.

A successful JSON response includes `token`, `token_id`, `token_type`, `subject_id`, `expires_at`, `ttl_seconds`, `trust_rule_id`, `granted_permission` and `scope` with organization, project ID and workspace ID. The response uses `Cache-Control: no-store`. A session bookmark may accompany it. Never log the JWT, bearer or signed URL.

```mermaid
stateDiagram-v2
    [*] --> Proof
    Proof --> Denied : invalid, unauthorized or replayed
    Proof --> Issued : acknowledged mint and JTI claim
    Proof --> Unconfirmed : lost transaction reply
    Unconfirmed --> Proof : fresh proof only
    Issued --> Expired : lifetime ends
    Issued --> Denied : live admission no longer matches
    Issued --> Admitted : accepted run stores admission
    Admitted --> Rechecked : phase authorization
    Rechecked --> Denied : trust changed
    Rechecked --> Allowed : live rule and required authority
```

These lifetimes are independent. A bearer can serve multiple eligible requests until expiry. An accepted run retains a reference to the GitHub identity and policy. The [live admission check](../../apps/control-plane/src/identity/credentials.ts) re-evaluates permission against the current workspace, project, rule and revision. Expiring a bearer alone cannot cancel an accepted run. An owner can approve a still-authorized handoff after the job ends.

The [run client](../../actions/shared/src/client.ts) requests a fresh proof before its next API call when 30 seconds or less remain. Each exchange issues a distinct token. The `subject_id` fingerprints the admission, including repository, ref, workflow, run ID, attempt, workspace, project, permission and rule revision. Renewal must preserve this subject and workspace. A deleted and recreated rule gets a new revision even if it reuses the name. The standalone auth action performs one exchange and never refreshes on behalf of later steps.

Exchange failures include 400 for conflicting credentials or invalid fields, 401 for an invalid proof, 403 for a denied target or policy, 409 for replay and 429 for too many requests from one address. Inspect the organization's GitHub activity for diagnostics. A request whose outcome is unknown needs a new proof. Never replay the JWT.

## 3. Run action lifecycle

The [job observer](../../actions/terroir-run/src/lifecycle.ts) consumes status snapshots. Polls can miss intermediate statuses and repeat old ones. Only the server commits the actual [run transitions](../../packages/domain/src/run.ts).

```mermaid
stateDiagram-v2
    [*] --> Prepare : validate event and exchange
    Prepare --> Upload : check workspace and package commit
    Upload --> Follow : digest accepted, one run submitted
    Follow --> Report : speculative result or no changes
    Follow --> Report : manual handoff, even if already approved
    Follow --> Applying : automatic job requests approval
    Follow --> Report : main moved, plan discarded
    Applying --> Follow : maintenance refused dispatch, recheck run
    Follow --> Applying : automatic job observes existing approval
    Applying --> Applying : stale plan observation
    Applying --> Report : applied or failed
    Follow --> Report : failed run
    Follow --> Incomplete : deadline or ambiguous response
    Applying --> Incomplete : deadline or ambiguous response
    Incomplete --> Report : preserve run link
    Report --> [*]
```

* **Prepare and upload.** Validate the event before exchanging credentials. Read the authorized remote workspace. Package only committed blobs from the checked-out `GITHUB_SHA`, using the [archive rules](../../actions/README.md#configuration-contents). Both plan modes request speculative configurations. Disable automatic queueing. PUT the archive to the same-origin signed upload path without a bearer or redirects. Poll for `uploaded` before creating a run. An in-flight upload still depends on its original grant.
* **Enqueue once.** Submit one `POST /api/v2/runs` with the configuration and workspace references, idempotency key, commit link and explicit `auto-apply=false`. Publish the ID and link immediately. If creation loses its response, inspect the workspace runs before another attempt. The job cannot supply an ID it never received.
* **Refuse an outdated commit.** GitHub keeps the original commit when a job runs again. If `main` moved while the plan ran, an automatic job discards its own plan and fails. This keeps the plan from holding up the newer run. During maintenance it waits and tries again, as for an approval. If GitHub or Terroir cannot be reached, the job ends as incomplete and the plan waits for a person. The server accepts a discard only while the plan awaits a decision, so it cannot stop an apply that a person already confirmed.
* **Observe and hand off.** Manual mode returns success after a finished plan and a confirmable decision. If a reviewer already approved, publish the observed status and leave execution in Terroir. A speculative job can only succeed with a completed plan. Automatic mode requires `apply`. Only one approval may reach the run handler. Once approval is accepted or observed, stale plan reads cannot authorize another request. Destroy requires `apply` even with a manual handoff.
* **End reliably.** A canceled, force-canceled, discarded or errored run fails the job. A deadline, lost approval response, incompatible transition or exhausted refresh reports `incomplete` and exits unsuccessfully. Keep the run link whenever known. Only a speculative job saves a run reference and subject in `GITHUB_STATE`. On cancellation the [post hook](../../actions/terroir-run/src/post.ts) reads that state, obtains a new grant for the same subject and cancels only a still-cancelable speculative plan. A manual handoff leaves the hook nothing to do.
* **Publish.** Report status and available counts to the step outputs and optional summary. For an applied run with `apply` permission, fetch one complete snapshot of the current workspace outputs. Expose sensitive values as null. A failed output export leaves the run status `applied` and fails the job. Inspect the run before any retry. Another writer may advance the head between apply and this read.

The [manifest](../../actions/terroir-run/action.yml) lists inputs and outputs. The action starts a single deadline before exchange. Git, upload, polling, confirmation and output reads all draw on this budget. Set a larger timeout on the GitHub job to allow for checkout and reporting.

The [run client](../../actions/shared/src/client.ts) retries an interrupted read or exchange up to three times for transport errors, HTTP 408, 429 and 5xx. Delays start at 500 ms and double. Honor a longer `Retry-After` in seconds or as an HTTP date. Stop if the next attempt cannot fit before the deadline. Each exchange attempt obtains a fresh GitHub proof. A changed subject or workspace ends the job.

An approval can return to observation **only** when its POST returns HTTP 503 with `X-Terroir-Admission: paused`. The [maintenance gate](../../apps/control-plane/src/index.ts) sends this pair before dispatch. Wait for `Retry-After` and back off between refusals up to 30 seconds, respecting longer server delays. Read the run again. Confirm only if the original plan is still awaiting approval. Follow any existing approval.

Any other confirmation error ends the job as incomplete. An unmarked 503 or lost reply can leave the outcome uncertain. Never replay the confirmation. Inspect the linked run and approve or discard it in Terroir if still pending. A new GitHub attempt has a different subject.

Optional PR comments and checks use the job's GitHub token. Grant only the write permissions in the [caller example](../../actions/README.md#example-caller). Both share a separate 15-second budget. A publication failure produces a warning. Keep raw server diagnostics and Terraform logs out of Markdown and command streams.

## 4. Operate and verify

Owners can manage callers from organization GitHub settings and workspace settings. Workspace settings also show inherited project rules. The [browser](../../apps/web/src/organization.tsx) pins a revision for edits and deletes. A 409 requires reviewing the current rule. Terraform uses idempotent PUTs to `/api/v1/admin/github-oidc-trust-rules/:id`. POST to the collection's `/test` endpoint as a workspace admin with `workspace_id`, `claims`, `requested_permission` and optional `requested_ttl_seconds`. Simulation returns match diagnostics.

The [audit stream](../../apps/control-plane/src/events.ts) correlates the GitHub run and attempt with exchange decisions and planned or terminal Terroir runs. Approvals and cancellation retain the actual decision maker. Reported run duration includes time waiting for approval. An audit record is historical evidence, never an active credential.

Follow the [rules for adding tests](../testing.md#adding-a-test). Keep the [policy property](../../packages/oidc/src/index.test.ts) and [shipped-action process and observation checks](../../actions/shared/actions.test.ts) local. Use disposable signed-proof tests for replay, renewal, expiration, revocation, reporting failures and post-cancellation. A genuine GitHub exchange needs a [hosted check](../../.agents/skills/verify/references/hosted-checks.md).

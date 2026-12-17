# Core user flows

These journeys describe what the operator should see, when a job can end and how to resume after an interruption. Use [chapter 10](../architecture/10-state-machines.md) for durable records and guards. The [validation record](../sprint/validation.md) distinguishes local demonstrations from hosted tests.

## 1. Finding your work

| Place | Path | What you can do |
| --- | --- | --- |
| Workspaces and projects | `/workspaces`, `/projects/:id` | Search by name, project or tag. Create or edit within your grants. |
| A workspace | `/workspaces/:id` | Inspect the last run and outputs. Review a lock, queue work or check upstream triggers. |
| History and details | `/runs`, `/workspaces/:id/runs`, `/workspaces/:id/runs/:run` | Inspect a plan or apply, follow logs and act on the exact run. |
| Workspace data | `/workspaces/:id/state`, `/workspaces/:id/variables` | Compare versions, inspect staged writes and review the sources of effective variables. |
| Workspace settings | `/workspaces/:id/settings` | Set execution policy, change sharing and inspect permitted workload or GitHub callers. |
| Automation | `/drift`, `/variables` | Review schedules, failed checks and reusable variable sets. |
| Organization | `/general`, `/permissions`, `/oidc`, `/tokens`, `/audit`, `/github` | Configure the installation, users, teams, credentials and workflow trust as allowed. |
| CLI consent | `/oauth/authorize` | Authorize the CLI login you started. There is no navigation link to this callback. |

Open the command palette with `⌘K` or `Ctrl+K`. Use a run link or exact ID to find work outside recent results. A link from a client may contain organization and workspace names. Terroir checks access and resolves it to the current workspace ID. An unavailable or unauthorized destination must not reveal other records.

**Live** reports the directory connection. A log has its own connection. A missed update or a change of identity can close an open dialog and refresh the view. A conflict means someone changed the reviewed data. Reopen the dialog and check the new settings before saving. If access disappears, stop retrying and ask an administrator to check the grant.

## 2. From installation to recovery

### Flow 1 · Install and transfer ownership

1. Start with a private working directory, a dedicated account or isolated namespace and a controlled hostname. Follow [the installer](../../infra/bootstrap/README.md). Generate a root, escrow the seed separately and record its fingerprint. Never commit local state, tokens, receipts or the seed.
2. Provision infrastructure, load the seed, deploy the services and attach the domain. Run the external probe before sending credentials. Expect browser redirects, public discovery and a machine-readable denial for an invalid bearer. A redirect on a machine path is a configuration error.
3. Configure the organization while the temporary credential is live. Verify that `platform-bootstrap` is remote, fixed in its project, and has no speculative plan or automatic apply. Revoke the initial platform and operator credentials. Reconcile any uncertain step from its receipt before resuming.
4. Sign in as owner and migrate under a writer fence. Verify the migrated bytes and destination using the [cutover checks](../../infra/bootstrap/README.md#migrate-once). Request a normal remote run and expect zero changes. A plain speculative `terraform plan` is intentionally disabled here. Stop if the plan changes anything.
5. Protect the repository before enabling a merge rule. Anyone able to change the merged configuration can run code with credentials held in bootstrap state. Only the organization owner can approve the resulting apply.

**After a lockout**, fence writers independently. Identify the exact version and digest from external receipts and audit. Follow [offline recovery](../../apps/cli/README.md) with scoped read access and the escrowed seed. Stop on a missing marker, contradictory history or uncertain head. Work from a protected copy, repair under a lock and check a no-change plan before restoring access to writers.

### Flow 2 · Sign in and make the first change

1. Follow the [local walkthrough](../../README.md#try-it-locally) with synthetic data or use the real installation hostname. In **Workspaces**, create a remote workspace in a permitted project. Confirm the name in the `cloud` block.
2. Run `terraform login HOST`. The CLI opens a browser. Complete Access sign-in, verify the host and user, and approve the pending login. The CLI redeems the one-time code over its loopback callback and stores a user credential. If the code expires or the callback fails, start a new login.
3. Run `terraform init` and `terraform plan`. Follow the run link. A speculative plan cannot be promoted. For an exact saved plan use `terraform plan -out=FILE` followed by `terraform apply FILE`. A changed state or input invalidates the saved plan.
4. Run `terraform apply` for a normal plan. Review the target, inputs, counts and logs. With state-read permission, open **Review proposed changes** to see the affected objects and top-level attribute names. Values and quoted instance keys are hidden in this view. Approve once, in the CLI or the browser. Open **State** to check the serial and digest, then verify `terraform output`. A workspace in local mode stores the checkpoint without a remote run.

Use an explicit target variable for deployment selection. The injected HTTP backend makes `terraform.workspace` equal to `default` during a remote phase.

### Flow 3 · Plan a pull request and hand off an apply

1. An owner configures separate plan and merge rules. Check the repository and owner IDs, event, exact workflow, audience, ref, environment and target. Use **Test claims** with synthetic decoded claims. A simulation issues no token.
2. Protect the repository and checkout. The [example workflow](../../actions/README.md) limits PRs to trusted contributors on same-repository branches. Administrators decide which authors, workflows and refs can obtain a proof. Planning runs arbitrary code with state and input access.
3. The action obtains fresh GitHub proof, exchanges it for bounded access, uploads the selected configuration and publishes the run link. The speculative job ends after its result. Optional comments or checks contain counts and a link. Never paste a bearer, signed URL or raw plan into a PR.
4. A protected push queues a new run. Under manual policy the job completes when the plan and link are available. The operator reviews and approves in Terroir later. A deadline before the plan is ready leaves an incomplete job with a link. Inspect the existing run before retrying.
5. For an ordinary workspace with explicit automatic approval, follow the same run through apply. A lost confirmation reply is an unknown outcome. Never submit a second approval just because the first response went missing. Bootstrap accepts only the protected-merge, owner-approved flow.

### Flow 4 · Diagnose drift and downstream work

In **Drift & schedules**, select a workspace with an applied configuration. Set a UTC check schedule or request a check now. A refresh-only plan reads the applied configuration. Inspect the plan and affected resources. A failed check preserves the last known drift. After five failures, repair the cause and explicitly resume the paused schedule.

Use **Queue remediation** to review a fresh plan. Checking drift does not apply it. An ordinary scheduled run has a separate clock and explicit approval setting. If both are due in the same minute, the scheduled run goes first and the drift slot stays due.

Configure a trigger on the downstream workspace. Only a changed, successfully applied upstream version qualifies. A cycle or a disabled edge cannot authorize new work. Inspect failed deliveries before choosing **Retry delivery**. A manual retry or changed target requires review.

### Flow 5 · Resolve a lock or an uncertain apply

| Observation | Safe next decision |
| --- | --- |
| A client holds the lock | Identify the holder, reason and current generation. Stop the writer first. A normal unlock belongs to the holder. Use an authorized force-unlock only against the exact stale lock. |
| A plan is waiting | Review, confirm or discard. A normal plan can hold the next writer position. A saved plan will rejoin the queue. |
| A phase is executing | Request **Cancel run**. If still executing after 30 seconds, an authorized admin may choose **Force cancel**. Verify termination. |
| A stop is unverified | Keep writers fenced. Confirmation of a cancel request proves only that the request was accepted. Account for any issued provider credentials. |
| An apply is uncertain | Compare actual infrastructure with the last confirmed checkpoint and any staged bytes. Record the receipt, head and reason. A provider can change infrastructure before Terraform writes state. |
| A staged file is diagnostic only | An administrator with state-read permission can download it in a protected environment. Reconcile resources before repairing state. A rejected checkpoint never becomes current automatically. |
| A previous state was correct | Review the redacted comparison. A rollback creates a new version. It leaves the real resources untouched. |

For a stopped uncertain apply, a workspace admin or an owner may choose **one** of the following. Bootstrap requires the owner.

- **Adopt** a verified eligible checkpoint under a fresh fence. Check the new serial and confirm the publication marker.
- **Reconcile without retry** when the recorded state is appropriate. Record the evidence and reason before reopening the workspace.
- **Retry with fresh plan** after explicitly accepting the possibility of duplicate or untracked resources, even if reconciliation is incomplete. Inspect the linked new run. The old receipt remains closed.

If the reviewed head or incident has changed, stop and read again. Unlocking alone never approves another apply.

### Flow 6 · Share outputs deliberately

Open **Settings → Output sharing** on the producer. Prefer named consumers. Organization or project scope follows membership and replaces the explicit list. **All approved outputs include sensitive values.** Treat the downstream code, state and readers as trusted. A normal `tfe_outputs` data source can write those values into consumer state. Use the ephemeral resource for supported ephemeral contexts. Revoking the grant stops future reads. It does not recall previously copied values.

### Flow 7 · Approve a service token change

On the bootstrap run use **Review proposed changes**. Compare the token resource, related grants and proposed replacements with the reviewed commit. Terraform stores service tokens in state. An organization owner can delegate permission to change team and organization tokens in the approval dialog. Leave it clear for other runs. The choice is audited and expires with the phase. A retry always needs a fresh approval.

## 3. Design references

The [original interactive prototype](wireframes/index.html) illustrates the design direction. Its sample identities, settings, timestamps, navigation and success states are illustrative. Use the routes and safeguards above for actual operation. See [the current web application](../../apps/web/README.md) for synchronization behavior.

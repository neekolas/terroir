# Run Terraform from GitHub Actions

Both actions ship with Node 24 bundles. Pin the **full commit SHA** of the reviewed Terroir repository in each `uses` line. If it is private, enable Actions access from the caller repository. The job needs Git and an Actions runner that supports Node 24. It does not install Terroir dependencies.

## Establish trust first

Configure [Cloudflare Access Bypass for machine routes](../docs/architecture/09-implementation-contracts.md). Terroir verifies a signed GitHub OIDC token at `/api/v1/ci/token-exchange`. The action uses the resulting short-lived bearer token for `/api/v2/*` requests. Signed uploads use only their scoped URL.

Action pins can stay on an earlier reviewed commit during a service upgrade. Update Terroir before changing the action pin. Check the new action against a test workspace first. Both actions expect the exchange to return `subject_id`. The run action obtains a fresh proof when its next request falls within 30 seconds of expiry. The workspace, GitHub identity, permission and rule revision must still match. See the [exchange and job lifecycles](../docs/architecture/08-github-actions-and-inbound-oidc.md).

Use a dedicated remote workspace. Restrict repository write access to trusted Terraform authors. Plan code can read state, input variables and credentials, run providers and send data elsewhere. Masking cannot prevent an intentional disclosure. A signed base repository ID alone cannot prove that a PR came from a trusted author. A contributor who can change a permitted workflow may bypass checks in its YAML. For untrusted contributors use separate tests with synthetic credentials and **do not configure a PR grant**. See [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc) and [Terraform's code trust model](https://developer.hashicorp.com/terraform/cloud-docs/architectural-details/security-model).

Merge the [CODEOWNERS example](examples/CODEOWNERS) into the infrastructure repo after granting the named reviewer teams write access. Review [example GitHub protections](examples/protections.tf) from a separate administrative Terraform root. Import any existing resources and review the plan before applying. Keep GitHub administration credentials outside Terroir jobs. Verify main protection, ownership of workflow changes, environment reviewers and branch restrictions. Keep the Terroir grant restricted to main even when the GitHub environment admits other protected branches.

Add a [GitHub trust module](../infra/examples/github-rule.tf.example) alongside the [workspace resource](../infra/examples/small-org.tf.example) and pass it the workspace, or use **Settings → GitHub Actions callers** as an owner. Give each rule one owner. Create explicit, enabled rules **for this workspace**. Verify both decisions in Terroir's simulator. Replace all sample identifiers with the target repository, numeric IDs and configured host. For the direct workflow below use these conditions.

| Condition                | Trusted PR                                                     | Protected merge                                              |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------ |
| Issuer                   | `https://token.actions.githubusercontent.com`                  | Same                                                         |
| Audience                 | `https://tf.example.com`                                       | Same                                                         |
| Repository               | `acme/infra`                                                   | Same                                                         |
| Repository ID / owner ID | `123456` / `7890`                                              | Same                                                         |
| Workspace                | `network`                                                      | Same                                                         |
| Event                    | `pull_request`                                                 | `push`                                                       |
| Workflow                 | `acme/infra/.github/workflows/terraform.yml@refs/pull/*/merge` | `acme/infra/.github/workflows/terraform.yml@refs/heads/main` |
| Ref                      | `refs/pull/*/merge`                                            | `refs/heads/main`                                            |
| Environment              | No condition                                                   | `production`                                                 |
| Maximum permission       | `plan`                                                         | `queue`                                                      |
| Lifetime                 | 900 seconds                                                    | 900 seconds                                                  |

For a reusable workflow, set the workflow condition to the exact `job_workflow_ref` of the reviewed reusable workflow pinned by SHA. Keep repository IDs, event and ref bound to the caller. Verify real claims before granting access. Remove unused rules. Narrow the action inputs and the grant together.

## Example caller

Place this in the **customer repository** at `.github/workflows/terraform.yml`. Replace the repository, action pin, hostname, organization and workspace. Add path filters for every configuration and shared module the workspace uses, and read how they interact with [outdated commits](#outdated-commits). The checkout uses GitHub's event commit, including the PR merge commit. Keep the privileged job free of untrusted commands.

```yaml
name: Terraform
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
  id-token: write
jobs:
  plan:
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 25
    concurrency:
      group: network-plan-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    steps:
      - uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10
        with:
          persist-credentials: false
          ref: ${{ github.sha }}
      - uses: acme/terroir/actions/terroir-run@REVIEWED_SHA
        with:
          hostname: tf.example.com
          organization: acme
          workspace: network
          mode: plan
  propose:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main' && github.ref_protected
    environment: production
    runs-on: ubuntu-latest
    timeout-minutes: 25
    steps:
      - uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10
        with:
          persist-credentials: false
          ref: ${{ github.sha }}
      - uses: acme/terroir/actions/terroir-run@REVIEWED_SHA
        with:
          hostname: tf.example.com
          organization: acme
          workspace: network
          mode: apply
          auto-approve: "false"
```

Both plan modes (`plan`, `speculative-plan`) produce a speculative configuration. For optional PR summaries set `comment-pr: "true"` and grant the plan job `pull-requests: write`. Set `check-run: "true"` with `checks: write` for a native check. Repeat `contents: read` and `id-token: write` if overriding job permissions. Reusable workflows need these permissions in the caller too. Upserts replace the Actions bot's workspace-specific comment. The job prints status transitions. Summaries contain counts and a link. Open the run in Terroir to see logs.

The merge job requests **queue only**. Review the linked plan and confirm that exact run in Terroir. Only for an ordinary, protected merge with explicit automation approval, change the merge rule to `apply` and set `auto-approve: "true"` to confirm automatically. A destroy always needs `apply`.

### Outdated commits

GitHub starts a job again with its original commit. A job can also reach Terroir after a newer merge. By default both actions refuse `queue` and `apply` unless `GITHUB_SHA` is still the newest commit on `main`. They read it with the job token, so the job needs `contents: read`. The run action checks again before it creates a run and before each automatic approval. If `main` moves while the plan runs, an automatic job discards the plan so that the run of the newer commit can proceed, and the job fails with the status `discarded`.

Set `allow-outdated-commit: "true"` if this doesn't suit your workflow. For example, a path filter can skip the newer commit, so no other job applies the earlier change. Reviewers can also take longer to approve an environment than the next merge takes to land. With this setting, anyone who can re-run a job can bring back the configuration of an earlier commit. Require a reviewer on the job's GitHub environment, which GitHub asks for on each attempt. Plans that cannot apply are never refused.

A re-run also uses the action version pinned in the old commit. After you update from a version without this check, older jobs can still run without it for as long as GitHub allows re-runs, which is 30 days. Require an environment reviewer during that time.

**Bootstrap** uses a separate repository and workspace. Use only the protected push trigger and `propose` job above, with the bootstrap repository, IDs, workflow, workspace and exact queue grant. Disable speculative runs, PR trust, auto-apply and unattended triggers. Only an organization owner can confirm after reviewing the linked plan. Merged plan code can read bootstrap state and use the run’s temporary management credentials. Protect the merge before planning. Keep deployment credentials out of the runner.

## Read the result

The job publishes the run link as soon as it receives the ID. An automatic job follows the apply. A manual job succeeds once the plan is available, even if approval is still pending. Check `steps.<id>.outputs.status` before starting downstream work.

| Status                                                 | What to do                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `planned_and_finished`                                 | Review a speculative plan or a run with no changes. No apply is pending.                                                                                                                                                 |
| `planned` or `planned_and_saved`                       | Review and confirm in Terroir. The job has handed off.                                                                                                                                                                   |
| `confirmed`, `apply_queued` or `applying`              | A reviewer has already confirmed. Follow the run link.                                                                                                                                                                   |
| `applied`                                              | The apply succeeded. With apply permission the job exports current workspace outputs. Sensitive values become null. A failed export fails the step while preserving `applied`. Do not repeat the apply to fetch outputs. |
| `canceled`, `force_canceled`, `errored` or `discarded` | The job fails. Review the run and any recovery warning.                                                                                                                                                                  |
| `incomplete`                                           | The job could not verify the outcome. Check the run or workspace history first. The action never retries an ambiguous write.                                                                                             |

Set `timeout-seconds` below the job timeout. Allow time for setup and up to 15 seconds of optional GitHub reporting after the deadline. A canceled job attempts cleanup only for an active speculative plan. Manual handoffs and mutations outlive the job.

If maintenance pauses automatic approval, the job waits and rechecks the same plan. If the job ends with `incomplete`, open the linked run. A plan still awaiting a decision can hold up later runs. Review it and confirm or discard it in Terroir. A new GitHub attempt cannot approve the previous attempt's plan.

## Configuration contents

The action packages committed Git blobs from `GITHUB_SHA` and requires a matching checkout. Commit the provider lock file. Exclude unrelated content with a gitignore-style `.terraformignore` at the upload root. The archive omits Git metadata, `.terraform`, state, crash logs, `.tfplan` files and `.env` files. Exclude links and submodules. Resolve Git LFS content outside this workflow. The preflight limits are 10,000 regular files, USTAR paths, 48 MiB expanded and 32 MiB compressed.

For a workspace configured with a subdirectory, upload from the repository root so sibling modules remain available. Otherwise `working-directory` selects the subtree to upload. Use `var-file` for committed, included files relative to the Terraform root. Terraform parses copies named `zz_terroir_00000.auto.tfvars` or `.auto.tfvars.json` in input order. Normal auto-file ordering applies. Use `vars` for one run variable per line. Keep secrets in Terroir. See [all run inputs and outputs](terroir-run/action.yml).

## Obtain a token for another trusted step

```yaml
- uses: acme/terroir/actions/terroir-auth@REVIEWED_SHA
  id: auth
  with:
    hostname: tf-prod.example.com
    organization: acme
    workspace: network
    permission: plan
    token-ttl: "300"
```

This example exports `TF_TOKEN_tf__prod_example_com` to later job steps. Set `export-tf-token: "false"` to use only the masked `steps.auth.outputs.token`. Never pass that output into a shell script through expression substitution. The token covers the requested workspace and expires without automatic renewal. CI permissions exclude state downloads and raw plan JSON. Use the run action for remote plans. See [auth inputs and outputs](terroir-auth/action.yml).

## Local verification

With the root frozen install and Node 24, run these commands from the repository root. The process test uses Git, OpenSSL and tar. It exercises a loopback HTTPS fixture without GitHub credentials.

```sh
pnpm --filter @terroir-infra/actions-shared build
pnpm --filter @terroir-infra/actions-shared check
node tools/lane.ts pnpm exec vitest run actions/shared/actions.test.ts
```

Commit the generated bundles with their source. To verify an existing checkout, run the check before rebuilding.

# Testing

Test at the cheapest boundary that can expose the failure. Local suites prove protocol, storage and process behavior. They cannot prove Cloudflare Access policy, native SSE-C, container scheduling or cloud credential exchanges. The [compatibility page](../apps/docs/src/content/docs/reference/compatibility.md) lists what has been verified and what still needs a live check.

## Commands

| Command from the repository root | What it exercises |
| --- | --- |
| `pnpm check` | TypeScript in every package, the committed Action bundles and the documentation site |
| `pnpm lint` | Oxlint, including the import boundaries of the portable packages |
| `pnpm test` | Unit, property and SQLite actor tests in Vitest |
| `pnpm integration node tests/state/check.ts` | State, locks and recovery against a local installation |
| `pnpm integration node tests/cli/check.ts login` | Stock CLI login. Use `local` or `remote` for the two execution modes. |
| `pnpm build` | Production bundles for the web app, Actions, Workers and documentation |

[GitHub Actions](../.github/workflows/test.yml) runs `pnpm test` on pull requests that are not drafts, with read-only access and no secrets. Run the other commands locally when a change affects them.

## Adding a test

Start with an upstream case or a public invariant. Prefer a real protocol, SQL, Worker or process boundary. Use a shrinking property test when combinations matter. Add a small unit test only when it exposes a subtle pure rule more directly.

A permanent test must:

- name the failure a user would see
- fail against the faulty implementation or a deliberate local fault
- cover something existing tests miss
- have an oracle independent of the implementation, a bounded runtime and deterministic isolation.

Leave out snapshots of implementation details, mock-call counts, broad happy-path matrices and tests that still pass when the feature is disabled. There is no coverage target. Drop a local case when an upstream fixture covers the same risk.

## Local lanes

[`tools/lane.ts`](../tools/lane.ts) runs `pnpm dev` and `pnpm integration` in an isolated lane. It leases a block of loopback ports, exports them as `TERROIR_*_PORT` and creates private scratch space at `TERROIR_TMP` under `.terroir/`. On exit it stops the process group, removes the scratch directory and releases the ports.

- Run one stack per checkout. Use a separate worktree or copy for each concurrent stack.
- Read ports from the environment. Never kill the process that holds a port. Start a new lane.
- Run one interactive `terraform login` at a time, because its callback ports come from discovery.
- Give each fixture its own subdirectory for `HOME`, `TF_DATA_DIR` and plugin caches. Save evidence elsewhere before exit.
- A command that starts its own session must clean it up.

The launcher removes common cloud and Terraform variables. It is **not a security sandbox**. Credential files, login profiles and the network stay reachable, and local providers run directly on the host. Use trusted fixtures and synthetic state.

## Upstream suites

Upstream tests are the strongest evidence of client compatibility. Run them by hand when qualifying a client version or changing a wire response. Start from the [client contract](architecture/12-terraform-client-contract.md), which also lists the assertions known to conflict with Terroir.

| Source | Setup |
| --- | --- |
| [go-tfe v1.112.0](https://github.com/hashicorp/go-tfe/tree/v1.112.0) | Root package. Set `TFE_ADDRESS`, `TFE_HOSTNAME`, `TFE_TOKEN` and `ENABLE_TFE=1`. |
| [hashicorp/tfe provider v0.84.0](https://github.com/hashicorp/terraform-provider-tfe/tree/v0.84.0/internal/provider) | Set `TF_ACC=1`, `TFE_HOSTNAME` and `TFE_TOKEN`. Select the resources in the [provider inventory](architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory). |
| [Terraform v1.17.3 cloud E2E](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/cloud/e2e) | Set `TF_ACC=1`, `TFE_HOSTNAME` and `TFE_TOKEN`. The harness builds Terraform and its [helpers](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/e2e/helper_test.go) manage organizations, so provisioning needs adapting. Exercise the signed release binary separately. |
| [Terraform state fixtures](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/states/statefile/testdata), [Wycheproof](https://github.com/C2SP/wycheproof/tree/main/testvectors_v1) and [X-Wing vectors](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/) | State edge cases and cryptographic vectors. Verify the same envelope in the Worker and in the offline CLI. Never generate expected bytes with the code under test. |

1. Use a disposable pinned checkout and a disposable installation. Check the target origin first. Never point an upstream test at a real organization.
2. List test names with `go test -list '^Test' <package>`. Select them with an anchored pattern, such as `go test -json -count=1 -parallel=1 -timeout=30m -run '^(TestProjectsList|TestWorkspacesLock)$' .`.
3. Prefer unmodified cases. Where setup assumes several organizations, adapt **only** provisioning, reset and fixture discovery. Leave client calls and assertions intact. An edited assertion is no longer upstream evidence.
4. Count unmodified, adapted, excluded, skipped and failed cases separately. An empty selection, or a parent that passes while required children skip, is a failure. Include negative controls such as a wrong host and a revoked token.

## Property and fault models

Generate command sequences with fast-check. Compare externally visible results with a small independent model. These are the invariants to preserve when changing each area.

- **One workspace, two clients.** Permute locks, retries, equal serials with different bytes, delayed uploads, unlock, restore and force unlock. There is one committed head per grant, no stale promotion, unchanged bytes on retry and idempotent audit delivery. Rejected state stays encrypted and recoverable.
- **Run and queue.** Duplicate events, restart steps, cancel during startup, confirm two saved plans and stop after a mutation but before its checkpoint. At most one mutation is active. A receipt cannot execute twice. Every waiter progresses or ends visibly.
- **Authorization.** Generate overlapping scopes, mismatched repository claims, lifetimes and stale bookmarks. A narrower permission never grants more. A replayed token identifier is refused. Revocation reaches an open log stream. An approved output reader never gets raw state.
- **Bytes and projections.** Split UTF-8, stream markers, archive blocks and ranges arbitrarily. Reassembly matches the source. Replay from any valid cursor converges without leaking.
- **Graph and timers.** Race reciprocal trigger edges, duplicate completions and duplicate schedule ticks. The graph stays acyclic. Each source change starts one downstream run per edge. Drift survives failed checks and never remediates itself.

Keep a minimized counterexample only when it adds lasting coverage.

## Performance scenario

Measure a release candidate with **100 workspaces, 10 simultaneous viewers, 5 parallel plans in distinct workspaces and a 50,000-line log**, plus state push and pull at 1 and 16 MiB. Use synthetic state and deterministic output. Record cold samples separately, take at least three comparable warm rounds and keep failed samples.

There is no latency gate. Wrong results, missing lines, leaked access, overlapping mutations and hangs are failures. The [performance page](../apps/docs/src/content/docs/reference/performance.md) holds published measurements.

## Hosted checks

Access, native SSE-C, containers, deployed Workflows, GitHub OIDC and cloud exchanges need a real deployment. Run these checks by hand against a disposable, isolated installation with synthetic data and its own buckets, database and hostname. Use dedicated cloud accounts for AWS and Google Cloud. Afterwards remove the resources and revoke the credentials. A passing local mock never stands in for a hosted result.

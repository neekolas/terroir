# Testing

Test at the cheapest boundary that can expose the failure. Local suites prove protocol, storage and process behavior. They cannot prove Cloudflare Access policy, native SSE-C, container scheduling or cloud credential exchanges. The [compatibility page](../apps/docs/src/content/docs/reference/compatibility.md) lists what has been verified and what still needs a live check.

## Commands

| Command from the repository root | What it exercises |
| --- | --- |
| `pnpm check` | TypeScript in every package, the committed Action bundles and the documentation site |
| `pnpm lint` | Oxlint, including the import boundaries of the portable packages |
| `pnpm test` | Unit, property and SQLite actor tests in Vitest |
| `pnpm integration node tests/state/check.ts` | State, locks and recovery against a local installation |
| `pnpm integration node tests/mcp/check.ts` | The official MCP client against a local installation and real Terraform runs |
| `pnpm integration node tests/cli/check.ts login` | Stock CLI login. Use `local` or `remote` for the two execution modes. |
| `pnpm integration node tests/cli/migration.ts` | Apply generated Terraform with the pinned provider against a local destination. Lose the state PUT response, resume, replay and verify one version. |
| `pnpm build` | Production bundles for the web app, Actions, Workers and documentation |

For each [workspace release](../packages/domain/src/terraform.ts), put the matching `terraform` binary first on `PATH` and run all three CLI checks. Pass the exact version after the mode, for example `pnpm integration node tests/cli/check.ts remote 1.14.9`. The local runner uses the same binary.

Use `TERROIR_TEST_MAX_BODY_BYTES=134217728 pnpm integration node tests/cli/migration.ts --large` for a synthetic 96 MiB state. This exercises the local storage implementation. Check the deployed route separately. For the offline migration assistant, run `node apps/cli/src/cli.ts migrate --demo`. Check selection, the generated file, simulated owner approval, pause, reload, resume and the final receipt.

[GitHub Actions](../.github/workflows/test.yml) runs `pnpm lint` and `pnpm test` on pull requests that are not drafts, with read-only access and no secrets. Run the other commands locally when a change affects them.

These procedures are written as agent skills, and people can follow them too:

- [Verify a change in the running app](../.agents/skills/verify/SKILL.md), with [local lanes](../.agents/skills/verify/references/local-lanes.md) and [hosted checks](../.agents/skills/verify/references/hosted-checks.md)
- [Run the upstream suites](../.agents/skills/run-upstream-suites/SKILL.md)

## Adding a test

Start with an upstream case or a public invariant. Prefer a real protocol, SQL, Worker or process boundary. Use a shrinking property test when combinations matter. Add a small unit test only when it exposes a subtle pure rule more directly.

A permanent test must:

- name the failure a user would see
- fail against the faulty implementation or a deliberate local fault
- cover something existing tests miss
- have an oracle independent of the implementation, a bounded runtime and deterministic isolation.

Leave out snapshots of implementation details, mock-call counts, broad happy-path matrices and tests that still pass when the feature is disabled. There is no coverage target. Drop a local case when an upstream fixture covers the same risk.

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

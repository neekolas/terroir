---
name: verify
description: Checks a Terroir change in the running app with a local stack, browser and stock Terraform. Use after changing runtime behavior, or to start or try Terroir locally.
---

# Verify a change locally

Everything here uses synthetic state on loopback addresses and needs no cloud account.

## Use the app

Run `pnpm dev` and keep it running. When it is ready it prints a temporary owner sign-in link. Open that link to reach the signed-in dashboard, then exercise what you changed.

## Run the integration checks

`pnpm integration` starts its own stack, runs one command against it and stops the stack.

| Change | Command |
| --- | --- |
| State, locks or recovery | `pnpm integration node tests/state/check.ts` |
| Agents and the MCP server | `pnpm integration node tests/mcp/check.ts` |
| CLI sign-in | `pnpm integration node tests/cli/check.ts login` |
| Local execution | `pnpm integration node tests/cli/check.ts local` |
| Runs, plans or logs | `pnpm integration node tests/cli/check.ts remote` |

A failed state check prints a seed and path. Pass both as arguments to replay it.

Only one stack runs per checkout, so stop `pnpm dev` first or use a second worktree. Read [local lanes](references/local-lanes.md) if a port is taken, or when you add a fixture.

## Know what this can't prove

Cloudflare Access policy, native SSE-C, container scheduling and cloud credential exchanges need a real deployment. If the change touches one, say it is unverified. Read [hosted checks](references/hosted-checks.md) before running one, and only do so when the person asks.

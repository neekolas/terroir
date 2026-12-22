# Terroir

Self-hosted Terraform Cloud alternative for one organization, built on Cloudflare Workers and Durable Objects. Stock Terraform and the `hashicorp/tfe` provider must work against it unmodified.

## Commands

- Install: `pnpm install --frozen-lockfile`
- Test: `pnpm test`, or one file with `pnpm vitest run path/to/file.test.ts`
- Types: `pnpm check`. Lint: `pnpm lint`. Format: `pnpm format`
- Local stack: `pnpm dev`

CI runs `pnpm lint` and `pnpm test`, and skips draft pull requests. Run `pnpm check` yourself before opening one. Local suites use synthetic state. Run them and fix what your change broke without asking.

## Constraints

- Code in `packages/` is shared by the Workers, the CLI and the web app, so it imports nothing from Cloudflare or `node:*`. Lint enforces this.
- Runner containers never receive R2 credentials, encryption keys or raw Cloudflare OIDC tokens. They reach state through `WorkspaceDO` over HTTP.
- Cloudflare Access is the only browser sign-in. Verify the `Cf-Access-Jwt-Assertion` signature. Don't rely on `ctx.access` in Workers that serve static assets.
- Terroir holds no OIDC signing keys. Outbound cloud identity goes through `apps/oidc-gateway`, which has no public routes.
- A lost reply from an apply doesn't prove that nothing changed. Don't retry it automatically.
- Text in the web UI uses Terraform terms, not internal ones such as Durable Object names, D1, R2 or KEK.

## Where to look

- Changing an API response: `docs/architecture/12-terraform-client-contract.md`
- Changing run, lock or recovery behavior: `docs/architecture/10-state-machines.md`
- Two documents disagree: `docs/architecture/09-implementation-contracts.md` wins
- Checking whether something is in 1.0: `docs/product/prd-1.0.md`
- Anything else about the design: `docs/architecture/README.md` is the index
- Adding a permanent test: `docs/testing.md`
- Editing `docs/`: keep only lasting reference, meaning the product as it exists or plans clearly marked as future. Link to code instead of copying it
- Editing the operator manual: `apps/docs/README.md`
- Auditing this repository with `security-audit`: pass `plan-units.cjs` the options `--exclude .agents/skills --no-threat-model`, or it audits the skills themselves. The skill is an unmodified copy of [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) at `ff8913c`, so don't edit it

Skills live in `.agents/skills/`. Give each one a matching link in `.claude/skills/`, because Claude Code doesn't read `.agents/`.

# A self-hosted Terraform Cloud alternative for one organization

*Repository review · December 16, 2026*

**Terrakube is the closest fit if Kubernetes is acceptable.** For a serverless build, study WebbPulse’s CLI integration and Tofugraph’s state management. I found no ready-to-deploy serverless option that supports the native Cloud workflow and allows a company to modify and run it internally.

## Project comparison

Native compatibility means the stock CLI accepts `cloud {}` with your hostname. An `http` backend shares state and locks but leaves execution to the caller.

| Project | What it covers | Main gap |
| --- | --- | --- |
| [Terrakube](https://github.com/terrakube-io/terrakube) | Native `cloud {}`, local and remote runs, teams, approvals, private registry and S3 storage. | Five pods with external Postgres, Redis and storage. Budget ~US$100/month for a single-worker DigitalOcean setup including those services. |
| [WebbPulse](https://github.com/WebbPulse/WebbPulse-Terraform) | Lambda serves the [native CLI workflow](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/backend/e2e/test_cloud_block.py). DynamoDB holds metadata, S3 stores state versions, and Step Functions launches Fargate tasks. | Fixed organization, remote execution and pre-created workspaces. The [license](https://github.com/WebbPulse/WebbPulse-Terraform/blob/main/LICENSE) excludes commercial use and modification. |
| [Tofugraph](https://github.com/tofugraph/tofugraph) | MIT-licensed Cloudflare Workers service with SQLite-backed Durable Objects, roles, audit history and PR runs through GitHub Actions or agents. | HTTP backend. Started in December 2026, with [state recovery work](https://github.com/tofugraph/tofugraph/pull/11) still open. |
| [Takosumi](https://github.com/takos-inc/takosumi) | Workers, D1, R2 and Durable Objects coordinate OpenTofu in Cloudflare Containers. | Custom API. The [self-host guide](https://github.com/takos-inc/takosumi/blob/main/docs/self-host/cloudflare.md#about-apply-and-destroy) supports plans but lacks the release digests needed for apply and destroy. |
| [InfraWeave](https://github.com/infraweave-io/infraweave) | Apache-licensed Rust platform with Lambda and Fargate execution on AWS. | Teams publish modules and deploy through InfraWeave’s own CLI or SDK. |
| [Statesman](https://github.com/Ripwords/statesman) | Vercel Functions, Neon Postgres and S3/R2. Encrypted state, version diffs, project permissions and scoped tokens. | HTTP only. Vercel’s request size limit caps state uploads. |
| [Terraform State Manager](https://github.com/bmanojlovic/terraform-state-manager) | Workers and D1 handle access and locking. R2 stores immutable revisions and backups. | HTTP only. No remote runner. |
| [Infrawrench](https://github.com/Infrawrench/Infrawrench/blob/main/git/README.md#terraform) | One Durable Object per workspace, R2 state history and approval-based CI runs. | HTTP backend tied to a larger Git platform. Its [license](https://github.com/Infrawrench/Infrawrench/blob/main/LICENSE) restricts production use. |

## What I’d require for a full internal replacement

1. **CLI compatibility.** Implement [service discovery](https://developer.hashicorp.com/terraform/internals/remote-service-discovery) and the [API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs) routes the CLI calls via `tfe.v2`. Support login, CI tokens, workspace selection, local and remote runs, outputs and state commands. Test with stock Terraform across supported versions.
2. **Recoverable state.** Encrypt versioned state in S3 or R2. Serialize writes per workspace, check lineage and serial, and support audited unlocks, rollback and controlled cross-workspace output access.
3. **Safe remote runs.** Pin Terraform versions, isolate runners, stream logs and queue runs per workspace. Apply the exact approved plan, reject stale plans and recover interrupted runs.
4. **Team workflows.** Provide SSO, team and workspace permissions, shared variables, secrets, short-lived cloud credentials, GitHub PR plans, policy checks, approvals and a dashboard with run history and audit logs.
5. **Independent operation.** Manage workspaces as code, publish private modules and providers, and document deployment, upgrades, monitoring, backups and restore. Skip tenant provisioning and billing. For serverless hosting, scale idle runners to zero.

**Cutover test.** Migrate a nonproduction workspace and verify a no-change plan. Apply an approved change, interrupt a second run, then recover state and destroy the test resources using only the organization’s tooling.

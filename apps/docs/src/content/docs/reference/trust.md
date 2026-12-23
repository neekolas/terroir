---
title: Trust boundaries
description: Check who can read Terraform state, what runs can do with secrets and when each credential expires.
---

**Treat anyone who can run their own Terraform code as a reader of that workspace’s secrets.** Even a speculative plan runs providers and data sources. They can read state, use plan credentials and send data elsewhere before anyone approves an apply.

For example, a GitHub job with `plan` permission cannot download production state through the API. The configuration it uploads can read that same state during a plan. Use an isolated workspace with synthetic inputs for untrusted contributions.

## Who can read what

| Access | What it exposes |
| --- | --- |
| Workspace `read` preset | Current and historical state, including plaintext secrets. State readers can also download available plan JSON. |
| Custom grant with run access only | Run details and logs. Masking cannot prevent deliberate disclosure. [Set up reviewers](/workspaces/access/). |
| `read-outputs` or an approved consumer workspace | All current outputs, including sensitive values fetched individually. Output sharing alone excludes historical versions and raw state. |
| Terroir token issued to GitHub Actions | One workspace within the granted scope. Even `apply` cannot download state, raw plan JSON or sensitive output values. |
| Control plane and its deployers | The service can decrypt stored data. Anyone who can replace its code can exercise that access. |
| Host allowed for [webhooks of agents](/workspaces/agents/#send-events-to-a-webhook) | The kind and time of run events, the IDs of the run and the workspace, and how much happened in the organization in between. No names, logs or values. |

Marking a variable sensitive hides its saved value in the variable API. Terraform still receives the value during remote execution. A [consumer](/workspaces/variables/) can copy an output into its own state. Revoking a grant prevents future reads but cannot recall copies.

## How clients authenticate

Cloudflare Access protects the browser and the consent page for `terraform login`. Terroir verifies the signed assertion and resolves permissions. Machine API paths bypass the interactive login and require their own credentials.

| Credential | Lifetime and scope |
| --- | --- |
| Browser session | The generated Access application sets an eight-hour session. Group grants expire with the signed assertion. |
| [AI agent](/workspaces/agents/) | A sign-in through Cloudflare Access lasts seven days, and Access checks its policy again every 15 minutes. It works only at `/mcp`. Terroir checks the person’s access and their rules for agents on every request. |
| Terroir installer | Browser sign-in grants the Terroir CLI owner access for up to one hour, without team or organization token management. The CLI keeps this login in memory. |
| Terraform CLI or personal token | Up to 90 days. `terraform login` stores the token on the caller’s machine. Sign in again in the browser to refresh group grants. |
| Team or organization token | Two years by default. Set an explicit expiry. Team tokens inherit team grants. Organization tokens administer ordinary workspaces. |
| [GitHub OIDC exchange](/runs/github/) | A Terroir token lasts 60 to 900 seconds. The run action can request a fresh token. A queued run can outlive the job. |

Terroir stores token hashes for API authentication. The Terraform provider can still record newly issued team and organization tokens in the state of the workspace that created them.

## What a runner receives

A phase credential lets remote Terraform read its workspace state through an HTTP backend. Only the apply phase can write state. The backend keeps bucket credentials and storage keys out of the runner.

[Cloud grants](/runs/credentials/) are separate from GitHub trust. The private gateway exchanges a Cloudflare identity token for provider credentials. The runner serves the resulting sessions to providers over loopback. The Cloudflare identity token stays in the gateway. Use a separate read-only cloud identity for planning.

The gateway requests 15 minutes from AWS and one hour from Google. Revocation stops refresh. Account for issued sessions until they expire. Verify provider refresh in a dedicated account before production use. See [release checks](/reference/compatibility/).

## Why bootstrap needs stricter controls

During [installation](/start/install/) the owner submits one initial configuration for the reserved `platform-bootstrap` workspace. Each phase of a bootstrap run receives a separate management token. It works only during that phase. The plan has read-only access to Terroir configuration. An [owner-approved apply](/runs/approvals/) can write to approved management endpoints. Managing team and organization tokens requires explicit permission on that approval.

:::caution[Protect the merge itself]
Bootstrap code can read any credentials in its own state. New installations keep Cloudflare deployment credentials out of Terraform. [Legacy installations](/operations/legacy/) still have a Cloudflare write credential in bootstrap state. Protect the branch, workflow and dependencies. Limit GitHub to queuing a plan on a protected push to `main`. The workspace rejects speculative plans and automatic applies.
:::

## Who can upgrade the installation

The owner starts [maintenance](/operations/upgrade/) with a Terroir login. The CLI uses separate temporary Cloudflare authority to deploy. Only the admitted bootstrap run can plan and apply during the upgrade. Its Terraform configuration selects cloud destinations through the generated gateway manifest. The operator CLI deploys the private Worker from that manifest. Verify each new destination before enabling access.

## Protect the recovery key

Terroir encrypts hosted state in R2 with a separate key per object. Bucket access alone cannot decrypt it. The control plane uses the installation seed in Secrets Store to unwrap keys. Choose an [independent vault or protected recovery file](/reference/setup/#choose-a-recovery-vault) and keep recovery access separate from bucket credentials. [Rehearse recovery](/operations/backup/) with synthetic state before relying on it.

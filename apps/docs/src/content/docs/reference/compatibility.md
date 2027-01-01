---
title: Compatibility and release status
description: Check the qualified CLI and provider versions, supported operations, limits and outstanding production validation.
---

**Release candidate.** Start with a [local run](/start/local/) or an isolated deployment. Keep production state on its current backend until the remaining live checks pass.

## Client versions

| Client | Evidence |
| --- | --- |
| Terraform @@TERRAFORM@@, 1.16.7, 1.15.9 and 1.14.9 | Stock CLI with `cloud {}`, login, initialization, local and remote execution, state operations, output, saved plans, apply and destroy. |
| `hashicorp/tfe` @@TFE@@ | [Organization import and Terraform resources](/workspaces/provider/), teams, team grants, variables, output consumers and triggers. |
| `go-tfe` 1.112.0 | Selected API scenarios including directories, runs, state, locks and output access. |
| `Mastercard/restapi` @@RESTAPI@@ | Terroir administration. Only the legacy infrastructure root pins `cloudflare/cloudflare` @@CLOUDFLARE@@. |

New workspaces default to Terraform @@TERRAFORM@@. To keep an older version, set [`terraform_version`](/workspaces/provider/#optional-workspace-module) to an exact release listed above. Use the same CLI version locally. Bootstrap and `-minimal-refresh` require @@TERRAFORM@@.

OpenTofu, private registries, VCS webhooks, external agent pools, policy checks and run tasks are outside this release.

Terroir serves **one organization per installation**. The organization exists at service startup. The installer imports it into Terraform. Organization create, rename and delete operations are unavailable. Use Cloudflare Access for browser login and [GitHub Actions](/runs/github/) for repository automation.

## Operational defaults

| Setting | Default |
| --- | --- |
| Single request | 95 MiB including encoding overhead. Verify the zone and all intermediaries before raising it. |
| Inline state | 12 MiB for the JSON request, 8 MiB per decoded file. For larger files, use the state version upload URL. |
| Root outputs | 2 MiB of compact JSON and 150,000 parser tokens in total, including sensitive values. [Resolve an output limit](/operations/troubleshooting/#state-upload-fails-with-http-413). |
| Configuration archive | 32 MiB compressed and 48 MiB expanded. Separate from the request limit. |
| Plan timeout | 60 minutes |
| Apply timeout | 120 minutes, configurable from 1 to 1,440 |
| Approval deadline | Seven days, configurable from 1 to 30 |
| State and audit history | Retained indefinitely |
| Closed-run logs and plan artifacts | 30 days, configurable. Active and recovery references remain protected. |

See the [installer reference](/reference/cli/) and [credential lifetimes](/reference/trust/).

## Upstream results

The upstream checks kept the original assertions. Adapted cases changed fixture setup to use a fresh single organization. All 273 passing selections ran again on `d41b4c3`. The two failed assertions, two timeouts and one skip retain their earlier results. SDK and provider counts refer to test functions. Terraform counts refer to individual scenarios.

| Suite | Original setup passed / selected | Adapted setup passed / selected |
| --- | ---: | ---: |
| go-tfe | 1 / 2 | 110 / 111 |
| Terraform provider for TFE | 1 / 1 | 136 / 137 |
| Terraform cloud E2E | — | 25 / 27 |

The SDK has one upstream skip and one failed assertion. The failed case expects a sensitive historical value in plaintext. Terroir returns `null` in output lists, following the [current API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-version-outputs). An authorized caller can still retrieve a sensitive value individually.

One [provider assertion](https://github.com/hashicorp/terraform-provider-tfe/blob/v@@TFE@@/internal/provider/resource_tfe_workspace_test.go#L2081) expects new workspaces to share state with the entire organization. Terroir uses the [current private default](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#create-a-workspace). [Approve output consumers explicitly](/workspaces/variables/#share-outputs-from-core-network-with-api-dev).

Two Terraform scenarios timed out waiting for an older tag migration prompt and plaintext variable overrides. Separate CLI checks verified the migrated state and final values. A tags-to-name case also failed once at workspace creation and passed on eight subsequent runs. Its initial failure remains unexplained.

## What ran locally

All four signed Terraform releases passed login, local execution and remote execution against a local service on macOS arm64 with `hashicorp/tfe` @@TFE@@. The upstream and hosted Terraform results on this page cover @@TERRAFORM@@ only.

The new installer ran against a local service with Terraform @@TERRAFORM@@. The first organization plan waited for owner approval, published state and passed a second plan with no proposed changes. Repeating the install left it managed. A separate approved run added a second workspace. The first refresh of a new workspace reported differences in the optional `trigger_patterns` and `trigger_prefixes` fields with no proposed changes.

A local upgrade rehearsal used Terraform with a simulated patch upgrade and a simulated gateway. Both interactive approval and separate approval reached `online`. The second run rejected an unrelated run ID before accepting the reviewed one.

## What ran on Cloudflare

An isolated deployment at `1423f2a` imported the organization and created the 19 resources in the [example](/start/organization/). A temporary service team could run Terraform in `api-dev` only. Stock Terraform completed remote plans, interactive apply, destroy and an apply with a pinned provider. A scheduled drift check left the state unchanged. Two states recovered after shutdown matched the original bytes and produced clean local plans.

The deployment used the Cloudflare CLI to provision infrastructure. The bootstrap variable held a synthetic value. The checks covered Access redirects. A genuine GitHub OIDC job completed a hosted plan on an earlier revision. The [full performance workload](/reference/performance/) and a later fix for rolling back large output lists ran locally.

On 23 December 2026 the versioned CLI, run from a source checkout, installed `0.0.1` in an account that already ran other services. A token with only the [documented permissions](/reference/setup/#authorize-deployment) was enough. The owner signed in through Access, approved the first plan, and the second plan showed no changes. The setup ran in Cloudflare Containers. From another folder with a new sign-in, stock Terraform 1.17.3 completed a remote plan, apply with a provisioner, repeated plan and destroy. A plan that failed with a sensitive variable in its error showed the error with the value masked. The limit on token requests refused a client after about 300 requests in a minute.

A separate test application checked what [AI agents](/workspaces/agents/) need from Cloudflare. Claude Code found the sign-in and reached the login page. Test agents signed in, renewed without a browser and stayed connected after the browser session ended. Revoking the person's sign-ins cut them off within 10 seconds, and a change of the Access policy stopped them from renewing. Cloudflare refused requests to public names that point to private addresses, and Access checked a request to a host in the same zone.

## What still needs a live check

- **Default hostname.** The hosted installation used a custom domain. Verify a `workers.dev` install without zone permissions, browser sign-in, WebSocket logs, stock Terraform, the TFE provider, remote runners and GitHub Actions on the generated hostname.
- **Release and upgrade.** Verify a published npm installation, image transfer into the customer registry without Docker, the maintenance window, owner approval and resumption after an interruption against a real deployment. The hosted installation built the image locally from source.
- **Recovery and self-management.** Verify vault recovery and a later `apply` of organization changes against a real deployment. The hosted installation used the `cloudflare-only` recovery option. Verify a sign-in with `mfa` set to `required` through a provider that reports it.
- **AI agents.** Verify a real agent against a deployed Terroir, from the sign-in to an event and a webhook. Verify that an open Terroir tab in the same browser stays signed in, and what signing out does to a connected agent. The sign-in uses Managed OAuth, which is a beta. The [MCP server](/workspaces/agents/) itself was checked locally with the official MCP client and a synthetic sign-in.
- **Login and recovery setup.** Verify Zero Trust team creation, Google sign-in, file recovery and resumption from a fresh clone with a new credential.
- **Cloud identities.** Verify exchange, scope, refresh and revocation on dedicated AWS and Google Cloud targets. A Cloudflare-managed proof and provider refresh with simulated responses have separate evidence.

See the [provider inventory](https://github.com/neekolas/terroir/blob/main/docs/architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory) for individual resources.

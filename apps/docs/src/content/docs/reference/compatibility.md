---
title: Compatibility and release status
description: Check the qualified CLI and provider versions, supported operations, limits and outstanding production validation.
---

**Release candidate · 17 December 2026.** Start with a [local run](/start/local/) or an isolated deployment. Keep production state on its current backend until the remaining live checks pass.

## Client versions

| Client | Evidence |
| --- | --- |
| Terraform 1.17.3 | Stock CLI with `cloud {}`, login, initialization, local and remote execution, state operations, output, saved plans, apply and destroy. |
| `hashicorp/tfe` 0.84.0 | [Organization import and Terraform resources](/workspaces/provider/), teams, team grants, variables, output consumers and triggers. |
| `go-tfe` 1.112.0 | Selected API scenarios including directories, runs, state, locks and output access. |
| `cloudflare/cloudflare` 5.30.0 and `Mastercard/restapi` 2.0.1 | Pinned by the installer for Cloudflare infrastructure and Terroir administration. |

Use the pinned versions first. The current workspace template and installer select Terraform 1.17.3. Qualify other stable releases with the same workflows before switching. OpenTofu, private registries, VCS webhooks, external agent pools, policy checks and run tasks are outside this release.

Terroir serves **one organization per installation**. The organization exists at service startup. The installer imports it into Terraform. Organization create, rename and delete operations are unavailable. Use Cloudflare Access for browser login and [GitHub Actions](/runs/github/) for repository automation.

## Operational defaults

| Setting | Default |
| --- | --- |
| Single request | 95 MiB including encoding overhead. Verify the zone and all intermediaries before raising it. |
| Configuration archive | 32 MiB compressed and 48 MiB expanded. Separate from the request limit. |
| Plan timeout | 60 minutes |
| Apply timeout | 120 minutes, configurable from 1 to 1,440 |
| Approval deadline | Seven days, configurable from 1 to 30 |
| State and audit history | Retained indefinitely |
| Closed-run logs and plan artifacts | 30 days, configurable. Active and recovery references remain protected. |

See the [installation inputs](https://github.com/neekolas/terroir/blob/main/infra/bootstrap/installation.auto.tfvars.example) and [credential lifetimes](/reference/trust/).

## Upstream results

The upstream checks kept the original assertions. Adapted cases changed fixture setup to use a fresh single organization. These are selected cases across multiple revisions. SDK and provider counts refer to test functions. Terraform counts refer to individual scenarios.

| Suite | Original setup passed / selected | Adapted setup passed / selected |
| --- | ---: | ---: |
| go-tfe | 1 / 2 | 110 / 111 |
| Terraform provider for TFE | 1 / 1 | 136 / 137 |
| Terraform cloud E2E | — | 25 / 27 |

The SDK has one upstream skip and one failed assertion. The failed case expects a sensitive historical value in plaintext. Terroir returns `null` in output lists, following the [current API](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-version-outputs). An authorized caller can still retrieve a sensitive value individually.

One [provider assertion](https://github.com/hashicorp/terraform-provider-tfe/blob/v0.84.0/internal/provider/resource_tfe_workspace_test.go#L2081) expects new workspaces to share state with the entire organization. Terroir uses the [current private default](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces#create-a-workspace). [Approve output consumers explicitly](/workspaces/variables/#share-outputs-from-core-network-with-api-dev).

Two Terraform scenarios timed out waiting for an older tag migration prompt and plaintext variable overrides. Separate CLI checks verified the migrated state and final values. A tags-to-name case also failed once at workspace creation and passed on seven subsequent runs. Its initial failure remains unexplained.

## What still needs a live check

- **Owner sign-in and self-management.** An isolated Cloudflare deployment exercised routing, Access redirects, real encrypted state publication, offline recovery and teardown. Repeat a clean install with the release revision, complete interactive owner login, move bootstrap state and approve the first platform change on that host. The local rehearsal used stock providers and a simulated Cloudflare API. It also replaced a disabled infrastructure token and verified clean plans before and after retiring the old binding.
- **Cloud identities.** Verify exchange, scope, refresh and revocation on dedicated AWS and Google Cloud targets. A Cloudflare-managed proof and provider refresh with simulated responses have separate evidence.
- **Deployment differences.** A genuine GitHub OIDC job completed a plan in a Cloudflare container on an earlier build. The first attempt exposed an empty lock-file issue, fixed before the successful retry. A separate live database check verified the fresh schema and the guard against deleting a workspace during automatic approval. The full [performance workload](/reference/performance/) ran locally.

See the [validation record](https://github.com/neekolas/terroir/blob/main/docs/sprint/validation.md) for revisions, exclusions and the [provider inventory](https://github.com/neekolas/terroir/blob/main/docs/architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory) for individual resources.

---
name: run-upstream-suites
description: Runs the go-tfe, hashicorp/tfe provider and Terraform cloud test suites against Terroir. Use when qualifying a Terraform or provider version, or after changing an API response that stock clients read.
---

# Run upstream suites

Upstream tests are the strongest evidence of client compatibility. Run them by hand when qualifying a client version or changing a wire response. Start from the [client contract](../../../docs/architecture/12-terraform-client-contract.md), which also lists the assertions known to conflict with Terroir.

| Source | Setup |
| --- | --- |
| [go-tfe v1.112.0](https://github.com/hashicorp/go-tfe/tree/v1.112.0) | Root package. Set `TFE_ADDRESS`, `TFE_HOSTNAME`, `TFE_TOKEN` and `ENABLE_TFE=1`. |
| [hashicorp/tfe provider v0.84.0](https://github.com/hashicorp/terraform-provider-tfe/tree/v0.84.0/internal/provider) | Set `TF_ACC=1`, `TFE_HOSTNAME` and `TFE_TOKEN`. Select the resources in the [provider inventory](../../../docs/architecture/07-bootstrap-and-terraform-module.md#3-official-hashicorptfe-provider-inventory). |
| [Terraform v1.17.3 cloud E2E](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/cloud/e2e) | Set `TF_ACC=1`, `TFE_HOSTNAME` and `TFE_TOKEN`. The harness builds Terraform and its [helpers](https://github.com/hashicorp/terraform/blob/v1.17.3/internal/cloud/e2e/helper_test.go) manage organizations, so provisioning needs adapting. Exercise the signed release binary separately. |
| [Terraform state fixtures](https://github.com/hashicorp/terraform/tree/v1.17.3/internal/states/statefile/testdata), [Wycheproof](https://github.com/C2SP/wycheproof/tree/main/testvectors_v1) and [X-Wing vectors](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/) | State edge cases and cryptographic vectors. Verify the same envelope in the Worker and in the offline CLI. Never generate expected bytes with the code under test. |

1. Use a disposable pinned checkout and a disposable installation. Check the target origin first. Never point an upstream test at a real organization.
2. List test names with `go test -list '^Test' <package>`. Select them with an anchored pattern, such as `go test -json -count=1 -parallel=1 -timeout=30m -run '^(TestProjectsList|TestWorkspacesLock)$' .`.
3. Prefer unmodified cases. Where setup assumes several organizations, adapt **only** provisioning, reset and fixture discovery. Leave client calls and assertions intact. An edited assertion is no longer upstream evidence.
4. Count unmodified, adapted, excluded, skipped and failed cases separately. An empty selection, or a parent that passes while required children skip, is a failure. Include negative controls such as a wrong host and a revoked token.

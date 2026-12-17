---
title: Cloud credentials for remote runs
description: Give Terraform separate AWS or Google Cloud identities for each workspace and phase, verify the deployed grant and revoke it safely.
---

[GitHub trust](/runs/github/) decides who can start work. A cloud grant decides what a running Terraform process can do. A workspace can have either, both or neither.

:::caution[Dedicated test accounts only]
The managed issuer has been checked on Cloudflare. Stock AWS and Google providers refreshed synthetic sessions in one long apply. Live exchanges and renewal on dedicated AWS and Google Cloud targets still need [release verification](/reference/compatibility/). Use disposable test identities until those checks pass.
:::

## 1. Prepare the cloud identity

Use a separate, trusted IAM root. Give the plan identity only the reads it needs. Limit the apply identity to its intended resources. A contributor who can run plan code can use any credentials provided to that phase.

- **AWS.** The [AWS root](https://github.com/neekolas/terroir/blob/main/infra/examples/aws-roles.tf.example) registers one provider for the Cloudflare issuer. It collects four audiences from the `api-dev` and `api-prod` modules. Each module creates its own plan and apply roles. If the provider already exists, extend its audience list in the root that owns it. [AWS allows only one provider for each issuer URL per account](https://docs.aws.amazon.com/IAM/latest/APIReference/API_CreateOpenIDConnectProvider.html).
- **Google Cloud.** The [Google Cloud root](https://github.com/neekolas/terroir/blob/main/infra/examples/google-roles.tf.example) provisions a workload identity pool for `api-prod`, a provider, two service accounts and separate impersonation bindings.

Follow the [IAM root setup](https://github.com/neekolas/terroir/blob/main/infra/examples/README.md#grant-access-to-a-cloud-provider). Assign permissions for the resources Terraform will manage separately. Both examples export `api_prod_grants`.

Use the private gateway's deployed Worker ID. The issuer is `https://oidc.cloudflare.com/accounts/<account-id>` and the subject is `worker:<gateway-worker-id>`. Use a unique prefix and the exact organization, project and workspace names. For the sample `api-prod` plan the audience is `terroir:acme:apps:api-prod:plan`. The apply phase has a different audience. Spaces in a project name become dots in the audience.

## 2. Bind a workspace and phase

Inspect `terraform output -json api_prod_grants` in the IAM root. Add a grant module alongside the [workspace resources](/start/organization/). Pass it the workspace and its project. This example allows a read-only AWS role during planning. Substitute the approved ARN.

```hcl
module "api_prod_grants" {
  source    = "./modules/terroir-workspace-grants"
  workspace = tfe_workspace.api_prod
  project   = tfe_project.apps
  cloud_grants = {
    plan = {
      aws = { roleArn = "arn:aws:iam::123456789012:role/api-prod-plan" }
    }
  }
}
```

For Google Cloud the phase entry uses `gcp = { provider = "...", serviceAccount = "..." }`. Use the full provider resource name starting with `projects/` and the service account email. For both providers, set both fields inside the same phase. Never include credentials or token values in the manifest.

In the existing `locals` block of `workspaces.tf`, replace the empty grant list. Leave the generated `org.tf` in place.

```hcl
gateway_grants = module.api_prod_grants.gateway_grants
```

If you also declare a grant module for development, use `concat(module.api_dev_grants.gateway_grants, module.api_prod_grants.gateway_grants)`. The gateway receives only the grant lists you include.

Have an owner review and approve the platform change. Inspect the `gateway_manifest` output for workspace ID, project ID, audience, phase and target. During a service upgrade the operator CLI deploys the committed manifest. For an ordinary Terraform apply, deploy the gateway separately.

## 3. Deploy, verify and enable

1. If you changed grants outside a service upgrade, follow the [gateway deployment procedure](/operations/upgrade/#manual-maintenance). Revoke existing grants before replacing the manifest. If `upgrade` deployed the manifest, skip the separate deployment.
2. Open **OIDC → Workload identity** as the owner. Compare **Issuer** and **Deployed digest** with the expected account and independently calculated digest. Stop on any mismatch.
3. Choose **Verify & enable** for each approved workspace and phase that is still disabled. Confirm the digest. Activation requires a successful exchange. A failed verification leaves the grant disabled.
4. For manual maintenance, finish the rollout checks and reopen admission. Test with an isolated workspace using the exact Terraform and provider versions you intend to run. Remove unrelated credentials and profiles. Set the region and project explicitly.

The private gateway exchanges Cloudflare's signed proof. The runner only receives provider credentials. It serves AWS container credentials or Google metadata over loopback during the phase. The gateway requests 15-minute AWS and one-hour Google sessions. Each refresh rechecks the active run and grant.

## 4. Confirm refresh and revoke

Follow the [identity and refresh checks](https://github.com/neekolas/terroir/blob/main/apps/oidc-gateway/README.md#verify-refresh-in-a-dedicated-sandbox). Verify callers in cloud audit logs. A refresh test needs a second identity read after credential expiry in the same running apply, with a new `cloud.credentials` event for that attempt.

**Revoke** stops new issuance and refresh. A project move also clears activation. A changed manifest can leave a grant marked **Revocation required**. Revoke it before enabling the replacement. Existing provider sessions can remain usable until expiry. Account for those sessions before removing disposable identities or resuming work after an incident.

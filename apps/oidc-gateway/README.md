# Private cloud credential gateway

The control plane calls this Worker over its `OIDC_GATEWAY` service binding. Only the gateway holds managed OIDC bindings. It has no routes, public hostname or preview URL. Its HTTP handler always returns 404. Keep deployment access to both Workers restricted. A person able to replace either Worker is trusted.

## Deployment order

1. Set `CLOUDFLARE_ACCOUNT_ID`, `GATEWAY_NAME` and `WORKER_NAME` (the control plane). Deploy the gateway once with `TERROIR_GATEWAY_MANIFEST` unset. This creates the service without any cloud authority.
2. Deploy the control plane with the gateway binding and the named `GatewayAuthority` RPC export. Apply the control plane migrations.
3. Configure provider trust to pin the [account issuer and exact deployed Worker subject](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/), with separate audiences for each phase. Use a read-only role or service account for plan. Terraform code running in a phase can use or disclose all credentials available to that phase.
4. Write `terraform output -json gateway_manifest` to a file. Set `TERROIR_GATEWAY_MANIFEST` to its absolute path. Build and deploy the gateway again with these settings. This adds a private callback to the control plane. Changing the Terraform output alone leaves deployed authority unchanged.
5. From the repository root, run `node apps/oidc-gateway/digest.ts "$TERROIR_GATEWAY_MANIFEST"`. As a human organization owner, compare the digest and targets with `GET /api/v1/admin/gateway`. Enable each grant with `POST /api/v1/admin/gateway/{workspaceId}/{phase}/{digest}`. Activation performs live, fixed-destination exchanges for every configured provider in that phase and discards the sessions. Verify real provider refresh in a dedicated test account before trusting production access.

The digest covers the entire normalized manifest, including grant order. Before changing or removing bindings, [drain the installation](../control-plane/MAINTENANCE.md) and revoke all active grants with `DELETE /api/v1/admin/gateway/{workspaceId}/{phase}`. Use the [operator release procedure](../../infra/bootstrap/README.md#deploy-a-release-or-gateway-change) to deploy and verify again.

## Grant and session lifetimes

| Grant state | Can issue or refresh?    | Transition                                                                                                                                              |
| ----------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disabled    | No                       | Activation reserves a unique epoch for this workspace and phase.                                                                                        |
| Verifying   | No                       | A successful probe may enable only its own reservation. Failure removes that reservation. After interruption, retry activation with a new epoch.        |
| Enabled     | Yes, with a live receipt | The project, epoch and manifest digest must still match. Revocation or a project move disables the grant. A different deployed manifest makes it stale. |
| Stale       | No                       | Revoke it before enabling the new manifest.                                                                                                             |

The [gateway](src/index.ts) checks authorization before exchange and again after recording the session expiry on the run receipt. The [runner](../../containers/tf-runner/src/credentials.ts) serves the AWS container credential protocol and Google metadata on a private loopback listener. A refresh requests a new session under the same phase and epoch. Phase completion closes the listener and cancels outstanding requests.

Revocation blocks further refresh. A new grant cannot revive an old receipt. Sessions already issued remain usable until expiry. The [exchange](src/exchange.ts) requests 900 seconds from [AWS STS](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html) and 3,600 seconds from [Google IAM](https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken).

## Verify refresh in a dedicated sandbox

Use a disposable tenant workspace and separate plan and apply identities. The [AWS](../../infra/examples/aws-roles.tf.example) and [Google](../../infra/examples/google-roles.tf.example) examples create trust in [dedicated IAM roots](../../infra/examples/README.md#grant-access-to-a-cloud-provider). Arrange read access for the Google test service account to look up itself. Keep other cloud credentials and profiles out of the runner. Use the pinned providers and set region and project explicitly. Never log session values, request headers or metadata responses.

1. Check the plan identity with [`aws_caller_identity`](https://github.com/hashicorp/terraform-provider-aws/blob/v6.75.0/website/docs/d/caller_identity.html.markdown) and a [`google_service_account`](https://github.com/hashicorp/terraform-provider-google/blob/v7.46.2/google/services/resourcemanager/data_source_google_service_account.go) read. Verify the actual caller in cloud audit records. Reading an account by name alone only proves access to that record. Avoid `google_client_config` here because [it writes the OAuth access token into state](https://github.com/hashicorp/terraform-provider-google/blob/v7.46.2/google/services/resourcemanager/data_source_google_client_config.go#L147-L155).
2. Test renewal in **one approved apply**. Allow at least 75 minutes for the apply and budget for the running container. A plan has a 60-minute deadline. In a fresh configuration, create a `terraform_data` marker and use [`depends_on`](https://developer.hashicorp.com/terraform/language/data-sources) to defer both identity reads until after that marker. Add a second `terraform_data` depending on both reads with a `local-exec` provisioner running `sleep 3675`. Repeat the identity reads after the pause. No cloud resource changes are necessary.
3. Require successful reads before and after the pause, matching apply identities, and a new `cloud.credentials` event per provider on the **same receipt** after the initial expiry. Check the audit trail for any extra dispatch. A separate run or a second grant does not demonstrate refresh.
4. Revoke the test grants, confirm issuance is denied, drain and remove the disposable bindings. Account for issued sessions until their recorded expiry. Remove the isolated trust resources after the run.

## Manifest version 1

Each workspace and phase may appear once. Use either provider or both. Omit an unused provider or set it to null. Project-level audiences omit the workspace segment. The grant still names an individual workspace ID and project ID.

```json
{
  "version": 1,
  "grants": [
    {
      "workspaceId": "ws-example",
      "projectId": "prj-default",
      "phase": "plan",
      "audience": "terroir:example:default:demo:plan",
      "aws": { "roleArn": "arn:aws:iam::000000000000:role/demo-plan" },
      "gcp": {
        "provider": "projects/123456789/locations/global/workloadIdentityPools/team/providers/cloudflare",
        "serviceAccount": "demo-plan@example.iam.gserviceaccount.com"
      }
    }
  ]
}
```

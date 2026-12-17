# Private cloud credential gateway

The control plane calls this Worker over its `OIDC_GATEWAY` service binding. Only the gateway holds managed OIDC bindings. It has no HTTP handler, routes, public hostname or preview URL. Keep deployment access to both Workers restricted. A person able to replace either Worker is trusted.

## Deployment order

1. Set `CLOUDFLARE_ACCOUNT_ID`, `GATEWAY_NAME` and `WORKER_NAME` (the control plane). Deploy the gateway once with `TERROIR_GATEWAY_MANIFEST` unset. This creates the service without any cloud authority.
2. Deploy the control plane with the gateway binding and the named `GatewayAuthority` RPC export. Apply the control plane migrations.
3. Configure provider trust to pin the [account issuer and exact deployed Worker subject](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-tokens/), with separate audiences for each phase. Use a read-only role or service account for plan. Terraform code running in a phase can use or disclose all credentials available to that phase.
4. Write `terraform output -json gateway_manifest` to a file. Set `TERROIR_GATEWAY_MANIFEST` to its absolute path. Build and deploy the gateway again with these settings. This adds a private callback to the control plane. Changing the Terraform output alone leaves deployed authority unchanged.
5. From the repository root, run `node apps/oidc-gateway/digest.ts "$TERROIR_GATEWAY_MANIFEST"`. As a human organization owner, compare the digest and targets with `GET /api/v1/admin/gateway`. Enable each grant with `POST /api/v1/admin/gateway/{workspaceId}/{phase}/{digest}`. Activation performs live, fixed-destination exchanges for every configured provider in that phase and discards the sessions. Verify real provider refresh in a dedicated test account before trusting production access.

The digest covers the entire normalized manifest, including grant order. Before changing or removing bindings, drain affected work and revoke all active grants with `DELETE /api/v1/admin/gateway/{workspaceId}/{phase}`. Deploy and verify again. Revocation blocks refresh immediately. Sessions already returned by [AWS STS](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html) or [Google IAM](https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken) can remain valid until the expiration recorded on the run receipt.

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

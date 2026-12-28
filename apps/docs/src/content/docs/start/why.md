---
title: Why Terroir
description: Deploy through GitHub OIDC, federate AWS and Google Cloud access, and keep the service and state in your own Cloudflare account.
---

## Use OIDC at both ends of a deployment

The usual path from a merge to a Terraform apply uses two independent identity checks. You can change who may start a run without changing what Terraform can do in the cloud.

1. **GitHub Actions → Terroir.** A merge to a protected branch starts a [workflow](/start/github/). GitHub issues an OpenID Connect (OIDC) token for that job. Terroir checks the repository and owner IDs, workflow, branch, event and environment against the workspace rule. It exchanges the proof for short-lived access to that workspace. GitHub needs no saved Terroir token.
2. **Terroir → AWS or Google Cloud.** Use [OIDC federation](/runs/credentials/) by default for cloud access. The private gateway exchanges a Cloudflare-issued identity for temporary AWS or Google Cloud credentials. Give planning a read role and apply a separate role scoped to the resources it manages. The runner can refresh credentials without a stored AWS access key or Google service account key.

The recommended GitHub rule allows the job to queue a plan. An owner approves changes to the Terroir configuration. People sign in through Cloudflare Access. The initial installation uses a [temporary Cloudflare API token](/reference/setup/#authorize-deployment). Live AWS and Google Cloud renewal checks are [still pending](/reference/compatibility/).

## Keep Terroir in a separate account

Terroir is fully self-hosted. Your Cloudflare account runs the service and stores your Terraform state, plans and logs. You control access and upgrades.

For the strongest isolation, dedicate a Cloudflare account to Terroir. Put the resources Terraform manages in other accounts or projects. Give application roles no access to the account that runs Terroir, its state storage or its recovery keys. Limit who can deploy the service itself. Someone who can replace its code can also access the data it decrypts.

## Choose your vault

Keep deployment credentials in your preferred vault and inject them only when needed. For the independent recovery key, use Infisical, a [helper for another vault](/reference/setup/#existing-vault) or a protected file. Cloudflare Secrets Store holds the runtime key. External recovery storage does not replace that key or automatically supply workspace variables. See [who can read secrets](/reference/trust/).

## Software and hosting costs

Terroir is free, open-source software under the permissive [MIT license](/mit.txt). There is no Terroir subscription. You pay for the Cloudflare services and other infrastructure you use. The runner downloads Terraform separately under [HashiCorp’s license](https://www.hashicorp.com/en/license-faq). Third-party tools and dependencies retain their own licenses. See the [font notices](/fonts.txt).

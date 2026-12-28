---
title: Variables and outputs
description: Share defaults across workspaces, resolve variable conflicts and grant a consumer access to current outputs.
---

Choose where to set a value based on how long it should last and who should share it.

| Where | When to use it |
| --- | --- |
| Terraform CLI | Supply a declared input for one run with `terraform plan -var="region=us-west-2"` or `-var-file=dev.tfvars`. |
| Bootstrap Terraform | Declare `tfe_variable`, `tfe_variable_set` and attachments in the platform repository to review changes in Git. Keep secret values out of Git. |
| **Variable sets** | Share saved defaults across multiple projects or workspaces. |
| **Workspace variables** | Save a value or override for a single workspace. |

In the [workspace example](/start/organization/), `api-dev` and `api-prod` both inherit `AWS_REGION=us-west-2` from the `region` set. The `network` project receives nothing from this set. Configure [cloud credentials](/runs/credentials/) separately.

## Set a default and override it

If you applied the example, start at step 3. Otherwise, sign in as the owner after [creating the projects and workspaces](/workspaces/access/). Use an idle development workspace. Changing the AWS region can change which resources Terraform sees.

1. Choose **Variable sets → New variable set**. Name it `region`, select **Organization** as **Owner**, leave both checkboxes off and choose **Save set**.
2. Under **Variables**, add `AWS_REGION` in category **Environment** with value `us-west-2`. Under **Projects**, choose **Attach** and select `apps`.
3. Open **api-dev → Variables → Effective variables** and check the source of `AWS_REGION`. Under **Workspace variables → New variable**, enter the same key and category with value `us-east-2`. Choose **Save variable**.
4. Check **Effective variables** again. The workspace now wins in `api-dev`. Production still inherits `us-west-2`. Delete the workspace override to restore the default before planning against the original region.

Use **Environment** for process settings and **Terraform** for declared input variables. For a list input, select **Parse Terraform value as HCL** and enter a value such as `["blue", "green"]`. Values are limited to 256 KiB each. For local execution, supply inputs on the machine running Terraform.

## Resolve a conflict

Terroir resolves each category and key separately. The first matching row wins.

| Order | Source | Within this row, first to last |
| --- | --- | --- |
| 1 | Organization-owned priority sets | Global, project attachment, workspace attachment |
| 2 | Project-owned priority sets | Project attachment, workspace attachment |
| 3 | Per-run Terraform inputs | CLI overrides for this run only |
| 4 | Workspace variables | Directly saved values |
| 5 | Ordinary project-owned sets | Workspace attachment, project attachment |
| 6 | Ordinary organization-owned sets | Workspace attachment, project attachment, global |

Ties within an attachment level go to the first set by name, then ID, in byte order. **Effective variables** shows saved inputs before per-run overrides. If the variable configuration changes after planning, create a new plan.

Choose the set owner at creation. Only the organization owner manages organization sets. A project-owned set stays in its project. Attaching a set requires write access to the set. On the target, you need project admin for a project attachment or variable write access for a workspace attachment. Either way, you also need the right to plan in every workspace that the attachment adds. If a project-owned set contains sensitive variables, attaching it to another workspace also requires project admin, because plans in that workspace can read them. Changing a project-owned set in any way, including its values, also requires variable write access in every workspace it reaches. For a set attached to the project, this includes workspaces created there later, so grants on individual workspaces are not enough. The rule applies to project admins too, where an override limits their team. Before you add a secret to a set, check its attachments. Every workspace already attached receives it.

An environment variable can change which servers a provider talks to and which programs it starts, as plan code can. The same variables reach plans and applies. Creating, changing or deleting one therefore also requires the right to plan in the workspace, or in every workspace that the set reaches. Renaming, reprioritizing or deleting a project-owned set that contains one requires it in all of those workspaces, and detaching such a set requires it in the workspaces that the set leaves. This matters only for custom access. The `write`, `maintain` and `admin` presets include both rights. Terraform variables need variable write access alone.

**Apply to all workspaces** includes `platform-bootstrap`. Keep application inputs scoped to their projects.

:::caution[Who can read a secret]
**Sensitive · write only** hides a saved value in the UI and variable API. Anyone who can run arbitrary plan code can still read it. Leave the value blank when editing to preserve a secret. Supply a value to rotate it, remove sensitivity or change its key, category or HCL setting. If Terraform manages the variable and you change only `hcl`, run `terraform apply -replace=<address>`.
:::

## What appears in run logs

Anyone who can read the run can see ordinary plan and output values in the log. Terroir automatically protects logs for bootstrap runs, sensitive inputs and CLI overrides. Protection stays on after an apply starts with sensitive inputs or Terraform saves sensitive values in state. Removing a variable can leave its old value in state.

In a protected log, follow resources by module, name and numeric index. For example, `module.api[0].aws_instance.web[…]` hides the quoted instance key. Some details appear only after Terraform stops, when Terroir can check the plan and state for new secrets. Terroir replaces known secrets with `[sensitive]`. If it cannot check the secrets or the run opens an ephemeral resource, it withholds those details.

Mark secrets as sensitive and run only trusted code. Masking can miss unmarked values, transformed secrets and old values Terroir never recorded.

## Share outputs from core-network with api-dev

Choose where to set a value based on how long it should last and who should share it.

| Where | When to use it |
| --- | --- |
| Terraform CLI | Supply a declared input for one run with `terraform plan -var="region=us-west-2"` or `-var-file=dev.tfvars`. |
| Bootstrap Terraform | Declare `tfe_variable`, `tfe_variable_set` and attachments in the platform repository to review changes in Git. Keep secret values out of Git. |
| **Variable sets** | Share saved defaults across multiple projects or workspaces. |
| **Workspace variables** | Save a value or override for a single workspace. |

In the [workspace example](/start/organization/), edit `tfe_workspace_settings.core_network` in `workspaces.tf`. The producer owns the grant. Set its consumer list to the workspace IDs allowed to read outputs.

```hcl
remote_state_consumer_ids = [tfe_workspace.api_dev.id]
```

Review and apply the bootstrap plan. Keep the complete list of approved consumers in Terraform. Setting it to `[]` revokes every consumer, including grants made in the browser.

For workspaces managed in the browser, open **Settings → Output sharing** as an admin of `core-network`. Leave the scope at `specific` and open **Choose consumers**. Select `api-dev` and retain every existing consumer that still needs access. Saving replaces the list. If the list changed, reload and review it. If some consumers are hidden, ask an admin who can see all of them to make the change.

With the `hashicorp/tfe` provider declared in `api-dev`, a remote run can read the latest published outputs using its own credentials.

```hcl
provider "tfe" {
  hostname = "tf.example.org"
}

data "tfe_outputs" "network" {
  organization = "acme"
  workspace    = "core-network"
}
```

The grant covers **every current output, including sensitive values**. It grants no raw state download or output history. A regular data source can copy secrets into consumer state. Use `ephemeral "tfe_outputs"` only where Terraform permits ephemeral values. Revoking access stops future reads. Rotate exposed credentials if existing copies matter.

Selecting `project` or `organization` under **Change scope** clears the named list. Returning to `specific` starts empty. `platform-bootstrap` cannot publish shared outputs. To queue a run when upstream state changes, add a separate [run trigger](/workspaces/automation/).

---
title: Review and approve a plan
description: Inspect a remote Terraform run, approve the exact plan you reviewed, or stop it and check the workspace before trying again.
---

Open the run link from Terraform or [GitHub Actions](/runs/github/), or select the run under **Runs** in the workspace. Match the workspace and run ID to your intended change. A GitHub job can succeed while the plan still needs approval.

## Check what can apply

| Run status | What it means |
| --- | --- |
| **planned and finished** | A speculative plan or a normal plan with no changes has finished. There is nothing to approve. |
| **planned** | The plan holds its place ahead of other writers. Approve or discard it before the **Decide by** deadline. |
| **planned and saved** | Other writers can proceed. Approval puts this run back in the queue and Terroir checks whether the plan is still current. |
| **confirmed** or **applying** | The decision is in. Follow this run through completion. |

A plain `terraform plan` is speculative. Run `terraform apply` to propose changes from your working directory and review the new plan. In the browser, **Queue run → Plan and request approval** reuses the last successfully applied configuration.

## Read the changes

1. Compare **Run console → Plan** with the intended code and inputs. Look for unexpected targets, destroys, output changes and drift.
2. With [state read access](/workspaces/access/), open **Review proposed changes**. Check each replacement's order. **Replace · destroy first** can mean downtime.
3. The table hides values. A `?` marks an attribute known after apply. `[…]` masks a quoted key, so two rows can look identical. If the log is incomplete or you cannot identify the affected resources, stop and verify the plan.

## Make one decision

You need apply permission, included in the `write` preset. You can approve your own run. Only an organization owner can approve or discard a `platform-bootstrap` plan.

- **Confirm & apply** opens a dialog. Check the workspace, run ID and counts again. Enter an **Approval comment** if required. Keep secrets out of this audit record. For a destroy run, type the workspace name. Confirm once.
- **Discard** permanently closes the plan. Terroir also discards undecided plans at the deadline, seven days after planning by default.

:::caution[Bootstrap approvals]
Leave **Allow this apply to manage team and organization tokens** clear unless the plan needs to change those tokens. The permission lasts for one apply. Terraform stores new tokens in state. Protect merges to the bootstrap repository. Merged code can read the credentials in state during planning, before approval. The first installation run cannot issue team or organization tokens.
:::

For an interactive `terraform apply`, you can type `yes` at the prompt instead of confirming in Terroir. Use the browser when you need to supply a comment or delegate token management. If the connection drops, reopen the same run before taking another action.

## Save a plan for later

In an initialized remote workspace, save and inspect the plan.

```sh
terraform plan -out=review.tfplan
terraform show review.tfplan
```

The file points to a remote run. Plain `show` masks values. Treat `show -json` output as secret. When ready, `terraform apply review.tfplan` approves that specific plan. Running `terraform apply` without the file creates a new one.

If state, effective variables, workspace cloud grants or GitHub trust changed, Terroir can reject approval or stop before apply. Discard any stale plan still waiting, then generate and review a fresh one.

## Verify or stop the run

Follow **Run console → Apply** until the run shows **applied**. In a [protected log](/workspaces/variables/#what-appears-in-run-logs), some details appear only after Terraform stops. Check **State** and the expected outputs. If the workspace shows **Locked**, check the holder and reason before asking the holder to unlock it.

Use **Cancel run** to request a graceful stop. After 30 seconds an admin can **Force cancel** a run still planning or applying. Cancellation cannot undo changes already made. For **Uncertain apply**, follow [recovery](/operations/recovery/) before starting another run.

See the [run lifecycle](/runs/lifecycle/) for the full sequence.

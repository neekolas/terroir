---
title: Drift and triggers
description: Check production for drift, schedule a regular plan and run a downstream workspace after an upstream apply.
---

Use a **drift check** to detect changes outside Terraform, a **scheduled run** to plan on a clock or a **run trigger** to react to another workspace. All three use the destination's last committed configuration. They never fetch a new Git revision.

You can set schedules before a remote workspace's first successful apply. Until then, Terroir skips both schedules without counting a failure. **Check now** and run triggers require an applied configuration. The reserved `platform-bootstrap` workspace cannot receive scheduled or triggered runs.

After installation, allow up to 15 minutes for the [Cloudflare Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) to propagate. Terroir checks for due work on each tick. A missed slot can still run later. Check the run history before starting a second run manually. Editing a workspace schedule uses the existing trigger.

## Investigate drift

The [small organization example](/start/organization/) checks `api-prod` daily at 06:00 UTC. The `api_prod_drift` resource schedules a refresh-only plan.

1. Open **Drift & schedules** and find `api-prod`. Choose **Check now** with plan permission. If the workspace is busy, wait for its [current run](/runs/lifecycle/) to finish.
2. A clean check reports `healthy`. For `drifted`, expand **Drifted resources** and follow **Inspect drift plan**. Compare the resource addresses and actions with any intentional changes outside Terraform.
3. If the committed configuration is still correct, choose **Queue remediation** with apply access. This creates a fresh plan for [manual review](/runs/approvals/). Terroir never applies the drift check itself. If the external change should stay, update the configuration first.

## Set a schedule

For a schedule marked **Managed by Terraform**, edit the schedule resource in your organization configuration. You can still choose **Check now**.

For a dashboard schedule, with settings access, choose **Schedule** on the workspace row. Use five numeric UTC cron fields in minute, hour, day of month, month and day of week order.

| Goal | Settings |
| --- | --- |
| Check for drift every morning | Enter `0 6 * * *` under **Cron expression (UTC)** and select **Enable scheduled checks** |
| Plan every Monday at 08:30 UTC | Enter `30 8 * * 1` under **Scheduled run** |
| Automatically apply scheduled changes | Set a regular run schedule and enable **Apply scheduled changes automatically**. This requires apply access |
| Stop regular runs | Clear **Scheduled run** and save. This also clears **Apply scheduled changes automatically** |

Both clocks can run on the same workspace. If they coincide, the regular run goes first and the check remains due. A busy workspace can delay either. If another editor changed the schedule, reopen it and review the saved settings. Wait for a pending automatic apply to finish before editing.

:::note[A partial apply pauses automatic approval]
Scheduled and triggered runs use the last applied configuration. If that apply was limited by `-target`, `-refresh-only`, `-destroy` or run variables, nobody has approved the rest of the configuration. The next scheduled or triggered plan with changes then waits for approval, even with automatic apply on. Approve it to resume automatic applies. You can also discard it and apply the whole configuration yourself.

Run variables come from `-var`, `-var-file`, exported `TF_VAR_*` values and the GitHub Action's `vars` input. If every apply uses them, automatic applies never resume. Set [workspace variables](/workspaces/variables/) instead.
:::

:::note[Pausing leaves existing plans in place]
**Pause schedules** stops future work on both clocks. To release a workspace held by a plan awaiting approval, review or discard that plan separately.
:::

Five consecutive automatic errors pause both schedules. Changing either active schedule or its automatic approval setting starts a new count. Late results from the previous settings do not count. A failed check preserves unresolved drift, so **Last check** may point to a newer attempt than **Inspect drift plan**. Canceled, discarded and expired plans give no health verdict.

Fix the failure and use **Check now** to verify. Manual checks can update the drift result without changing the failure count. Clear **Pause schedules** in **Schedule** and save to resume and reset the count.

## Run api-dev after core-network changes

With read access on `core-network` and settings access on `api-dev`, open **api-dev → Settings → Run triggers → Add trigger**. Select `core-network` as **Source workspace**. For a Terraform-managed installation, declare the edge with the two workspace IDs.

```hcl
resource "tfe_run_trigger" "network_to_dev" {
  sourceable_id = tfe_workspace.core_network.id
  workspace_id  = tfe_workspace.api_dev.id
}
```

Terroir rejects duplicates, self-references and cycles. Each successful upstream apply that advances state queues one delivery per trigger. Grant [output access](/workspaces/variables/) separately if the downstream code needs values.

Triggered plans require approval by default. **Settings → Edit settings → Automatically apply triggered runs** is independent of ordinary and scheduled auto-apply. A destination settings change invalidates automatic approval for the original revision.

If delivery fails, Terroir waits five minutes between attempts. After five failures, inspect the warning under **Run triggers**. Check remote execution and the destination's committed configuration. With destination settings and queue access, choose **Retry delivery**. Terroir looks for the original run first. Any new plan created on retry requires approval.

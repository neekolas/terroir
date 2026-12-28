---
title: Projects and permissions
description: Set workspace defaults, give a team access, and check which rights follow a member or a workspace.
---

In the [workspace example](/start/organization/), `acme` has two projects for application and network infrastructure. Its `developers` team starts empty.

| Project | Workspace | Developers |
| --- | --- | --- |
| `apps` | `api-dev` | `write` |
| `apps` | `api-prod` | Read runs only |
| `network` | `core-network` | No grant |

The production grant uses custom permissions. Developers can follow runs and read logs. They cannot download production state through this grant.

## How to tell who manages a resource

**Managed by Terraform** means you can inspect the resource in the dashboard, but you cannot edit or delete it there, even as an owner. Change the [organization configuration](/start/organization/#where-to-make-changes) and review the plan. You can still approve runs, read logs and inspect history with the usual permissions.

Terroir uses the credential that saves the configuration.

| How you save a change | Where to make the next change |
| --- | --- |
| Dashboard signed in through Cloudflare Access | Dashboard or Terraform |
| Bootstrap Terraform apply with a temporary run credential | Terraform |
| Personal, team or organization API token, including a script | Terraform or an authorized API client |

Each resource has its own owner. For example, a workspace can be read-only while a variable you added in the dashboard remains editable. A team's name, direct membership list, group mapping and access grants are separate. A workspace's output sharing follows the workspace. A variable set's assignments follow the set.

:::note[Imports and upgrades]
Reading a resource, including during an import, does not claim it. The first API write makes it read-only in the dashboard. Removing it from Terraform state does not unlock it. On upgrade, projects and workspaces retain their previous management flag. Older resources without a flag remain editable until an API write. Check your configuration before editing them.
:::

## Add a teammate

1. Check the [organization setup](/start/organization/). By default, Cloudflare Access admits only the owner's email through the selected provider. Add approved email addresses or email domains to the members policy in Access. Keep the owner and any [MFA requirement](/reference/setup/#require-mfa) in place. See [MFA recommendations](/start/login/#recommended-mfa). A whole domain allows everyone who authenticates with that domain to join.
2. As the owner, open **Permissions → Members → Add member** and enter the email. An invitation alone cannot pass Access. Someone admitted by Access can also join on first sign-in.
3. Open **Permissions → Teams** and select **Members** beside `developers`. Choose **Add member** for a direct assignment.
4. For group membership, the owner can instead choose **Edit groups** in that panel. Enter one exact group name per line from the signed `custom.groups` or `groups` claim. Have the member sign in again and check the membership label.

Direct assignments persist. Group access expires with the Access assertion, even if a CLI token lasts longer. **Remove direct membership** leaves group access intact. Check the identity provider and the team mapping. Clearing a mapping affects everyone in that group.

Only the owner can use **Change role** to promote an active member to organization admin. Admins can manage ordinary projects, workspaces and teams and read the audit log. The reserved `platform-bootstrap` workspace stays under owner control.

For offboarding, the owner can choose **Permissions → Members → Remove**. This disables sign-in, removes team memberships, revokes the member's user tokens and stops their [AI agents](/workspaces/agents/). Returning users need a new invitation.

The owner cannot be removed. If the owner leaves:

1. Block their sign-in at the identity provider.
2. End their open session. In Cloudflare Zero Trust, [revoke the user's sessions](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/), or wait until the [eight-hour session](/reference/trust/) has expired. An open session can still create tokens.
3. Have an organization admin sign in to the dashboard and open **API tokens**. Select **Owner** and revoke every token.
4. Revoke the organization token and any team token the owner may have a copy of. Reload each list to confirm it is empty.

An admin can revoke these tokens but cannot create replacements.

## Grant access to runs only

1. In **Permissions → Teams**, create a **New team** named `reviewers`.
2. In **Permissions → Access**, select the `api-prod` workspace, choose **Grant access** and select `reviewers`.
3. Keep the default `custom` grant. Check that **Runs** is `read`, **State** and **Variables** are `none` and **Lock workspaces** is off. The `read-outputs` state setting would include sensitive outputs.
4. Review logs for sensitive content, then add members to `reviewers`. Check their other grants before relying on this restriction.

The access list shows grants at the selected target. Teams with organization-wide rights, such as **Manages all workspaces**, appear above it and in **Permissions → Teams**. Rights add up across project grants, workspace grants, organization privileges and teams. **Override this team’s project permissions** drops only this team's inherited project grant on this workspace. The team can then no longer change project variable sets that reach this workspace, unless it has variable write access here. Values it saved earlier stay in place, so review **Effective variables** after you add an override. **Revoke** removes one grant.

Saving a grant with **Override this team’s project permissions** needs permission to manage team access on the project as well as `admin` on the workspace. A workspace admin alone cannot use it to limit the admins of the project, but can remove an override or the whole grant.

The [Terraform Cloud presets](https://developer.hashicorp.com/terraform/cloud-docs/users-teams-organizations/permissions/workspace) all include raw state access. To reserve downloads for administrators, give other teams custom grants with **State** set to `none` across both projects and workspaces. Planning can still execute code that reads state.

| Preset | What it allows |
| --- | --- |
| `read` | View runs, outputs, raw state and readable variables |
| `plan` (workspace) | Also run speculative plans, whose code can read secrets |
| `write` | Also queue and apply runs, write variables, lock workspaces and save state from local execution |
| `maintain` (project) | Also change settings and create workspaces |
| `admin` | Manage access and administer the target |

A project grant can only give permissions that you have yourself, on the project and on each of its workspaces. For example, a team with the custom permission **Team access: manage** cannot make itself or another team project admin. A team that only has the organization permission to manage projects cannot create project grants, because every grant includes access to workspaces. The owner and organization admins can give any grant.

### Who can write state directly

Runs save state themselves. In a workspace with remote execution, only organization admins and the owner can write it any other way. This covers `terraform import`, `terraform state mv`, `terraform state rm`, `terraform state push` and moving existing state into the workspace. Others can use [`import`, `moved` and `removed` blocks](https://developer.hashicorp.com/terraform/language/import) in a reviewed run.

With local execution, `terraform apply` saves state from your machine. This needs the `write` preset, or a custom grant with **Runs** set to `apply`, **State** set to `write` and **Lock workspaces** on. Without the state permission or the apply permission, `terraform apply` can change resources and then fail to save its state.

When a write is refused, Terraform leaves the workspace locked. Check that no local apply was running, then [unlock it](/operations/recovery/).

Whoever can change the execution mode decides which of these rules applies. Anyone with settings access to the workspace, its project or the organization can.

Configure [GitHub callers](/runs/github/) separately from team membership.

## Create or move a workspace

The organization starts with **Default Project** and remote execution. Create a project in **Permissions → Projects** or use the default. In **Workspaces → New workspace**, choose the project and leave the working directory empty when the workflow uploads just `plans/api`. If you upload the entire repository, set it to `plans/api`. Execution can inherit from the project, then the organization. Ordinary workspaces allow speculative and destroy plans by default. Automatic applies and output sharing start off.

To move a workspace you manage in the UI, open **Settings → Edit settings**, change **Project** and select **Save changes**. You need `admin` on both projects. Workspace admin alone is insufficient, and so is the `move` permission of a custom project grant. A team whose access to the workspace is limited by an override cannot move it. If the workspace changed during editing, reload and compare the current settings before saving again.

A move cancels the pending runs of the workspace: queued runs, running plans and plans that wait for approval. A saved plan can take up to an hour to show as canceled, but it can no longer be applied. While an apply is running, or after an interrupted apply that is not confirmed as stopped, the move is refused. Settle the apply and move the workspace then. If `platform-bootstrap` makes the move, start its apply when the workspace is idle, because a refused move fails the bootstrap apply.

The workspace keeps its ID, schedule, run triggers and direct team grants, and these stay active in the new project. Recheck them together with inherited execution, [variables and output sharing](/workspaces/variables/) and [cloud credentials](/runs/credentials/). [GitHub callers](/runs/github/) of the workspace are deleted, so the owner must add them again for the new project. If Terraform manages a caller, the next bootstrap run proposes to create it again. Moving drops direct attachments to sets owned by the old project. A producer sharing with its project now shares with the new project.

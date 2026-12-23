# 13 — Agents

An AI agent works through one person and can never do more than that person. Each person has a policy that covers all of their agents. This chapter describes the policy, which exists today, and the [MCP server](#3-mcp-server-future) that will use it.

## 1. Policy

A policy is a list of rules. Each rule names a project or a workspace and one level. A workspace rule replaces the rule of its project. A project rule covers workspaces that join the project later. Without a rule there is no access.

| Level | Agents may |
| --- | --- |
| No access | Nothing. Use it to leave one workspace out of a project rule. |
| View | Read workspaces, variables that are not sensitive, runs and logs |
| Start runs | Also start runs that never apply by themselves, and cancel runs |
| Approve runs | Also approve a waiting plan |

[`agentPermissions`](../../packages/rbac/src/index.ts) maps a level to capabilities. An agent gets the capabilities that both the level and the person's current rights allow. No level includes state, outputs or changing settings. Agents never reach the workspace that manages Terroir.

A rule can name a level above the person's own rights. It then has no effect beyond those rights. The page says so where the person has less in every workspace that the rule covers. If a project rule covers none that they can see, it compares their rights in a new workspace of that project.

## 2. Who can change what

The [handlers](../../apps/control-plane/src/identity/agents.ts) accept only a browser session.

| Control | Who | Notes |
| --- | --- | --- |
| Allow agents | Organization admins | Off after installation and after an upgrade. Policies stay when it is turned off. |
| My agents | The person | Independent of the admin's switch below |
| A person's agents | Organization admins | An admin can turn them off, and only an admin can undo that. An admin cannot undo a person's own choice. |
| Rules | The person | Nobody can widen the access of another person's agents. Admins can read all policies. |

Removing a member deletes their policy, so a new invitation starts without agent access. Each change is in the audit log. A new level or switch position is recorded with it.

A person who may approve runs in a workspace can set off more than that run. If a [run trigger](04-workflows-runners-and-streaming.md#6-schedules-drift-and-triggers) starts a run elsewhere that applies automatically, the page warns next to the rule.

## 3. MCP server (future)

This part is not implemented. The server will use one address, `/mcp`, behind its own Cloudflare Access application with Managed OAuth. It will offer tools to inspect, start and approve runs, and events when runs change. It will read the policy on every call and again just before an approved apply starts. It will leave out variable values, and redacted plans will get their own permission because today they need access to state.

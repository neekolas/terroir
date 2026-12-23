---
title: Let AI agents work in Terroir
description: Choose what AI agents may see and do, connect one over MCP, and check or stop what they do.
---

An AI agent can connect to Terroir over the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) to find out why a run failed, and start or approve runs if you allow it. It works on your behalf and never has more rights than you. To have an agent install Terroir, see [Install with an agent](/start/agents/).

Agents are off until an admin allows them.

## Choose what agents may do

1. As the owner or an organization admin, open **Agents** and turn on **Allow agents**.
2. Each person opens **Agents**, chooses **Add access** and selects a project or a workspace. One set of rules covers all agents of that person.

| Level | Agents may |
| --- | --- |
| **No access** | Nothing. Use it to leave one workspace out of a project. |
| **View** | See workspaces, the names of variables, runs, planned changes and logs |
| **Start runs** | Also start runs, and cancel any run in the workspace until its plan is finished. What an agent starts never applies without approval. |
| **Approve runs** | Also approve or discard a waiting plan and cancel a running apply. Both can change real infrastructure. |

A rule for a workspace replaces the rule of its project. If you lose access to a workspace, your agents lose it at the same time.

No level lets an agent open state, outputs or the values of variables, change settings, approve a destroy run or reach `platform-bootstrap`.

An agent reads logs as you do. Terroir hides or masks the secrets that it knows, but in a workspace without sensitive variables a log shows the ordinary values that Terraform prints.

:::caution[Text in a run can mislead an agent]
Anyone who can change a configuration can put text into a log, an error or a resource name. An agent may take it for an instruction. Allow **Approve runs** only where you accept that risk.
:::

## Connect an agent

Copy the **MCP address** from the **Agents** page. It is the same for everyone in the organization. For Claude Code, for example, replace the host and run:

```sh
claude mcp add --transport http terroir https://tf.example.org/mcp
```

The agent opens your browser, and you sign in through Cloudflare Access as usual. The sign-in lasts a year, and Cloudflare checks every 15 minutes that you may still use Terroir. The agent never sees your password or a Terraform token.

The agent has to support revision `2026-07-28` of the protocol. Older clients cannot connect.

You must have signed in to Terroir in the browser once before an agent can connect. If you get access through a group of your identity provider, the agent has it only while your browser sign-in lasts. Open Terroir in the browser to renew it.

### Allow an agent that runs on the web

A new installation accepts agents that run on your own computer. An agent on a website, or an app with its own link type, returns from the sign-in to another address. A Cloudflare administrator has to allow that address once.

1. In Cloudflare Zero Trust, open **Access controls → Applications** and edit the application whose name ends in `/mcp`.
2. In **Advanced settings**, find **Managed OAuth** and add the address to **Allowed redirect URIs**. Take it from the documentation of the agent. For Claude on the web it is `https://claude.ai/api/mcp/auth_callback`.
3. Leave the policy, the identity provider and the other settings as they are. An upgrade stops if the policy or the identity provider changed.

## Let an agent wait for runs

An agent does not have to ask again and again. If its client supports the Events extension of MCP, it can follow runs and hears when:

- a run starts, waits for approval, fails or completes
- a drift check finds changes that were made outside Terraform.

It can follow one workspace or all that it may see, and leave out runs that never apply. After a break of up to seven days it catches up on what it missed. If you take away its access to a workspace for a while, it can miss the runs from that time. If some of your access comes from groups of your identity provider, the agent hears nothing after your browser sign-in ends, and catches up when you open Terroir again. Only an agent that follows a single workspace goes on, if you have access to that one without a group.

### Send events to a webhook

An agent that runs as a service can have events sent to an address of its own. It adds the webhook itself, but only for a host that an admin allows. At first there is none.

1. As an admin, open **Agents** and choose **Allow host** under **Webhook hosts**.
2. Enter the exact host name, such as `hooks.example.com`. Subdomains need their own entry.

Every public host name is possible. Terroir never sends to an internal address, and no setting changes that. It refuses IP addresses and internal names such as `localhost` or `*.internal`, uses only `https` on port 443, and follows no redirects. Cloudflare refuses the connection if a public name points to a private address.

A message contains the kind of event, the time, the IDs of the run and the workspace, and a number that grows with all activity in the organization. The agent reads the rest from Terroir with its own rights. Everyone’s agents can use an allowed host, so allow only hosts that you trust with this information.

Your own webhooks are listed on the **Agents** page, where you can remove them. If a receiver fails five times in a row, Terroir pauses until the agent renews the webhook. It continues with the event that failed.

## Check what agents did

**Recent activity** on the **Agents** page lists what your agents did in the last seven days, up to 2,000 entries: which runs and logs they opened and what was refused. Agents choose the name shown there themselves.

The history of a run shows who started, approved or canceled it, and through which agent. Admins find everything in the **Audit log**, and see under **Everyone’s agents** who uses agents and what they allow.

## Stop agents

| To stop | Do this |
| --- | --- |
| Your own agents | Turn off **My agents** |
| The agents of one person, as an admin | Turn them off under **Everyone’s agents**. The person cannot turn them back on. |
| All agents, as an admin | Turn off **Allow agents**. The rules stay for later. |
| An agent that you no longer control, for example on a lost computer | Turn off **My agents** at once. Then have a Cloudflare administrator [revoke your sign-ins](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#per-user), turn **My agents** on again and connect your other agents anew. |
| One webhook | Remove it under **Webhooks**. An agent that is still connected can add it again. |
| All webhooks to a host, as an admin | Remove the host under **Webhook hosts** |

Each switch takes effect with the agent’s next request, and before the next message to a webhook. An apply that is already running continues. To disconnect a single agent, remove the server in that agent. Its webhooks can continue for up to 30 minutes, so remove them under **Webhooks** as well.

Removing a member in **Permissions** also stops their agents and deletes their rules. Do this for everyone who leaves. Disabling the account only at your identity provider does not stop their agents, because Cloudflare asks the provider only when someone signs in. If the provider reports removed accounts to Cloudflare through [SCIM](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/scim/) with user deprovisioning, their sign-ins end as well.

## If an agent cannot connect

| Symptom | First check |
| --- | --- |
| The **Agents** page shows no address, or the sign-in page never opens | [Upgrade Terroir](/operations/upgrade/). The upgrade adds the sign-in for agents, also if someone deleted its Access application. [Legacy installations](/operations/legacy/) do not support agents. |
| Cloudflare rejects the redirect address | [Allow it](#allow-an-agent-that-runs-on-the-web) |
| The sign-in works, but every request is refused | Sign in to Terroir in the browser once with the same account. Then check the switches on the **Agents** page. |
| The agent cannot add a webhook | An admin has to allow the exact host. The receiver has to be reachable from the internet over `https` and answer within 5 seconds. |
| The agent finds no workspaces | Add access on the **Agents** page, and check that you can open the workspace yourself |

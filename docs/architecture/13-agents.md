# 13 — Agents

An AI agent works through one person and can never do more than that person. Each person has a policy that covers all of their agents. This chapter describes the policy and the [MCP server](#3-mcp-server) that enforces it.

## 1. Policy

A policy is a list of rules. Each rule names a project or a workspace and one level. A workspace rule replaces the rule of its project. A project rule covers workspaces that join the project later. Without a rule there is no access.

| Level | Agents may |
| --- | --- |
| No access | Nothing. Use it to leave one workspace out of a project rule. |
| View | Read workspaces, the names of variables, runs, planned changes and logs |
| Start runs | Also start runs that never apply by themselves, and cancel runs that have not finished planning |
| Approve runs | Also approve or discard a waiting plan, and cancel an apply |

[`agentPermissions`](../../packages/rbac/src/index.ts) maps a level to capabilities. An agent gets the capabilities that both the level and the person's current rights allow. No level includes state, outputs or changing settings. Agents never reach the workspace that manages Terroir.

A rule can name a level above the person's own rights. It then has no effect beyond those rights. The page says so where the person has less in every workspace that the rule covers. If a project rule covers none that they can see, it compares their rights in a new workspace of that project.

## 2. Who can change what

The [handlers](../../apps/control-plane/src/identity/agents.ts) accept only a browser session.

| Control | Who | Notes |
| --- | --- | --- |
| Allow agents | Organization admins | Off after installation and after an upgrade. Policies stay when it is turned off. |
| Webhook hosts | Organization admins | No host after installation, so agents cannot use [webhooks](#5-webhooks). |
| My agents | The person | Independent of the admin's switch below |
| A person's agents | Organization admins | An admin can turn them off, and only an admin can undo that. An admin cannot undo a person's own choice. |
| A webhook | The agent and its person | The person can remove it on the page. Removing the host or turning agents off [ends it too](#52-delivery). |
| Rules | The person | Nobody can widen the access of another person's agents. Admins can read all policies. |

Removing a member deletes their policy, so a new invitation starts without agent access. Each change is in the audit log. A new level or switch position is recorded with it.

A person who may approve runs in a workspace can set off more than that run. If a [run trigger](04-workflows-runners-and-streaming.md#6-schedules-drift-and-triggers) starts a run elsewhere that applies automatically, the page warns next to the rule.

## 3. MCP server

The [server](../../apps/control-plane/src/mcp.ts) is one address, `/mcp`. It speaks only the 2026-07-28 revision of the Model Context Protocol, which has no sessions. Each request stands alone.

### 3.1 Sign-in

`/mcp` belongs to its own Cloudflare Access application with Managed OAuth. Cloudflare registers the agent, shows the consent page and keeps the tokens. Terroir gets the same signed assertion as from a browser, with a different audience in `MCP_ACCESS_AUD`. [Each audience](../../apps/control-plane/src/identity/common.ts) works only at its own address. The console refuses the sign-in of an agent, and `/mcp` refuses the one of a browser, a request with an `Origin` header and every Terraform token. Without `MCP_ACCESS_AUD`, or if it equals `ACCESS_AUD`, no agent can connect.

The [installer](../../tools/bootstrap/provision-access.ts) creates this application with the members policy, the same identity provider and an audience that it records in the installation journal. An upgrade adds it to an older installation before the maintenance starts, and again if someone deleted it. It does so only when no upgrade to an older release is in progress, because an older release stops at an application that it does not know. Installations from the legacy installer have none. Out of the box it admits agents that redirect to the local computer. An operator can add the redirect addresses of hosted agents in Cloudflare, and later commands accept that change. They stop if the policy, the identity provider or the audience changed.

A person signs in once a year for each agent. In between, the agent renews a token that lasts 15 minutes, without a browser. Cloudflare then checks the Access policy again, with what the identity provider said at the sign-in. So every way to take access away has its own delay:

| What happens | The agent loses access |
| --- | --- |
| A switch, a rule or the membership changes in Terroir | With its next request, and before the next event on an open connection |
| An administrator revokes the person's sign-ins in Cloudflare, or all of this application | Within seconds. An open connection can last until its token expires. |
| The Access policy no longer allows the person | When its token expires, after 15 minutes at most |
| The account is disabled only at the identity provider | When the year ends, or at once if the provider reports it to Cloudflare through SCIM |

A [webhook](#52-delivery) has no token of its own. After a change in Terroir it stops before its next message. If only the sign-in ends, it stops within 45 minutes.

An agent keeps the durations that applied when it signed in. A change in Cloudflare counts from the next sign-in.

A test application on Cloudflare confirmed the second and third row on 2026-12-23. The full year and SCIM are not tested. It also showed:

- An agent finds the sign-in even if another application covers the whole host. Cloudflare serves the document that describes it.
- Agents stay connected when the person's browser session ends.
- The identity names the agent. The claim `oauth.client_id` differs between two agents of a person and stays the same when an agent renews. Cloudflare does not document it, and Terroir does not use it.

An agent's sign-in cannot create a member or refresh their groups. Its person has to sign in with a browser first. Rights that come from identity provider groups end when that browser sign-in ends.

### 3.2 Rights

The principal has the kind `agent` and the ID of its person. Every request reads the three switches, the person's rights and the policy again. The [intersection](../../apps/control-plane/src/identity/authorization.ts) is computed in one place, for all handlers. Just before an approved apply starts, the same check runs once more. Turning agents off does not stop an apply that is running.

Tools call the public API inside the Worker as the agent. A [route list](../../apps/control-plane/src/identity/credentials.ts) limits them to the few paths that they need, so a new API route is out of reach until someone adds it.

These rules hold at every level:

- A run that an agent starts waits for approval, even if the workspace applies automatically.
- Agents cannot start or approve a destroy run, target single resources or set variables.
- An approval needs a comment.
- Canceling an apply takes the right to approve, because it can leave infrastructure half changed. For people, the right to start runs is enough.
- Agents get the names of variables without values, planned changes without values, and logs as people see them. In a workspace that never held a secret, a log includes the ordinary values that Terraform prints. They get no download links.
- A workspace that the policy hides looks as if it did not exist. Only the audit log tells the two apart.

### 3.3 Tools and tasks

[Six tools](../../apps/control-plane/src/mcp/tools.ts) read: `list_workspaces`, `get_workspace`, `list_runs`, `get_run`, `get_run_changes` and `get_run_log`. `start_run` and `cancel_run` appear when the policy allows starting runs somewhere, and `approve_run` when it allows approving them. Tools copy named fields from the API into their answers, so a new API field does not reach agents by itself. `get_run` includes the error that Terraform printed and what differs from the last apply.

`start_run` and `approve_run` return a [task](../../apps/control-plane/src/mcp/tasks.ts) if the client supports the Tasks extension, and otherwise the run. A task is a view of one phase of a run and has no storage of its own. It completes when the plan waits for a decision or the run ends. A failed run completes it with an error that includes Terraform's own message. Cancelling a task only ends the wait. `cancel_run` stops Terraform.

Text in logs, errors, messages and names can come from anyone who can change a configuration, and can try to steer an agent. The server marks it as data, but only the policy limits what a misled agent can do.

### 3.4 Records

Every tool call is in the audit log under the person, with the name that the agent gives itself. Nothing is decided by that name. A reading tool returns nothing if its record cannot be written. Calls that are refused before a tool runs, such as an unknown tool or invalid input, are recorded too. Equal calls are [counted](../../apps/control-plane/src/events.ts) for a minute instead of stored one by one. Changes also have the usual entry of the API request behind them. A run shows who started and decided it, and through which agent. The public API names only the person.

The same record feeds *Recent activity* on the Agents page. The [audit actor](../../apps/control-plane/src/events.ts) keeps seven days of calls, at most 2,000 for each person, next to the events it has not archived yet. A person sees only their own agents there. A hidden workspace and a missing one are the same refusal, also in the count of repeated calls.

All agents of one person share a rate limit.

## 4. Events

An agent can [follow runs](../../apps/control-plane/src/mcp/events.ts) instead of asking again and again. The server implements the Events extension of the protocol, with an open connection, with polling and with [webhooks](#5-webhooks).

| Event | When |
| --- | --- |
| `run.created` | A run was started |
| `run.needs_approval` | A plan waits for a decision |
| `run.failed` | A plan or an apply failed |
| `run.completed` | A run was applied, had nothing to change, or was canceled or discarded, or a plan-only run finished |
| `workspace.drift_detected` | A drift check found changes. The run in the event is that check. |

An event holds the run ID and the workspace ID, nothing else. The agent reads the rest with `get_run`, under its current rights. It can limit a subscription to one workspace and leave out runs that never apply.

The [audit actor](../../apps/control-plane/src/events.ts) writes an event in the same transaction as the audit entry behind it, and keeps it for at least seven days. The cursor of an agent is a number in the audit log. After a pause the agent continues from its cursor. If events that it could see are already gone, the answer says so. The same event can arrive twice, always with the same ID.

[One function](../../apps/control-plane/src/mcp/feed.ts) decides which events an agent gets. It reads the events first and then the switches, the person's rights and the policy, so nothing is sent that was taken away in between. A hidden workspace is refused like a missing one. The size of an answer depends only on events that the agent may see. The cursor grows with every audit entry, so an agent can tell that something else happened in the organization, but not what. On an open connection it moves only with an event for the agent, because the connection looks right after each run event and would show its time. Timing can still show that run events happen somewhere: an open connection ends early in a very busy organization, and an event waits up to a second behind another one.

A subscription to all workspaces leaves out the events that the agent may not see at that moment. If a rule or a right returns, an agent cannot count on getting them later. The subscription is refused once the agent may not see any workspace. Access from an identity provider group is different, because it ends with every browser sign-in and usually returns the next day. While it is missing, a subscription is refused with a message that says so, and the agent continues from its cursor afterwards. Only one that names a workspace that the agent still sees goes on.

An open connection waits on [OrgHubDO](../../apps/control-plane/src/events.ts), which only signals that run events may exist. The connection also looks once a minute, so a lost signal causes a delay but no loss. When agents are turned off, the hub closes the connection at once. Otherwise it ends after an hour or just before the sign-in expires, and the client connects again. It also ends after 400 checks, because one request may query D1 only 1,000 times. Many events at once cause one check a second. One person's agents can hold 50 connections. A client that disappears frees its place with the next heartbeat, within 30 seconds.

A followed event is recorded like a tool call, with its type and the chosen workspace but not each run. A refusal is recorded too, except for an unknown event type or invalid input. An idle connection adds no records.

## 5. Webhooks

An agent that runs as a service can have the same events sent to an address of its own. The protocol library checks the request, asks the receiver to confirm it with a code and [signs](../../apps/control-plane/src/webhooks/post.ts) each message with the secret of the agent. It follows [Standard Webhooks](https://www.standardwebhooks.com/). A message holds what an event holds, so it reveals two IDs, the type and a time. Its own ID contains the number in the audit log, so a receiver can also tell how much happened in the organization between two messages.

### 5.1 Where Terroir may send

Terroir sends only to hosts that an admin has listed. An admin can list any public host name. No setting, variable or level lets a deployed installation send to an internal address. Several checks stand behind each other:

| Check | Where | Refuses |
| --- | --- | --- |
| [Form of the host](../../apps/control-plane/src/webhooks/address.ts) | When an admin lists it, when an agent adds a webhook and before every request | IP addresses in any spelling, single words, `localhost`, names that end in `.internal`, `.local` or another reserved ending, and Terroir's own host |
| [Form of the address](../../apps/control-plane/src/webhooks/address.ts) | When an agent adds a webhook and before every request | Everything but `https` on port 443, and a user name or password |
| [List](../../apps/control-plane/src/webhooks/post.ts) | Before every request, from the primary database | A host that is not listed, or no longer. An entry covers exactly one host and none of its subdomains. |
| Redirects | Every answer | A redirect counts as a failure and is never followed. |
| Address behind the name | Cloudflare, when it connects | A name that resolves to a private, loopback or link-local address |

A Worker cannot see which address a name resolves to, so Terroir cannot make the last check itself. Cloudflare [documents it](https://developers.cloudflare.com/workers/runtime-apis/fetch/) as always active for deployed Workers, whatever their compatibility flags. A lookup of our own before the request would prove nothing, because the answer can change in between.

A test Worker on Cloudflare confirmed the check on 2026-12-23, over `http` and `https`. No request reached anything:

| The public name resolves to | Answer |
| --- | --- |
| `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `127.0.0.1`, `169.254.169.254`, `0.0.0.0`, `255.255.255.255` | 530 |
| `::1`, `fd00::1`, `fe80::1`, and `10.0.0.1` or `127.0.0.1` written as an IPv6 address (`::ffff:…`) | 530 |
| `100.64.0.1`, `198.18.0.1`, `224.0.0.1`, `240.0.0.1`, and `10.0.0.1` inside `64:ff9b::/96` or `2002::/16` | 403 |
| `192.0.0.1`, `192.0.2.1` | 522 after 20 seconds. Cloudflare tried to connect, and nothing answered. |

Cloudflare documents the first two rows, except for the IPv6 forms of IPv4 addresses. For everything else, the deeper protection is that a Worker has no route into a private network unless someone adds a binding for one, and Terroir has none.

A host in the same Cloudflare zone could otherwise be reached behind Access. The flag `global_fetch_strictly_public` in the [deployment configuration](../../tools/bootstrap/deploy-config.ts) sends such a request through the front door, like one from outside. Terroir refuses to send without the flag. In the same test, a request to a host behind Access in the same zone got the answer of Access (401), not the one of the Worker behind it.

A local stack never contacts a real host. Its development server [replaces](../../apps/control-plane/vite.config.ts) the one line that sends with a call to the receiver of a test. A build does not contain that code.

### 5.2 Delivery

[AgentWebhooksDO](../../apps/control-plane/src/webhooks/actor.ts) keeps all webhooks and sends one event after the other for each of them. At most five requests run at once, two for one person and three to receivers whose last answer took more than a second. So slow receivers leave room for the others from their second request on. The address and the secret are sealed like other secrets, because an address can contain a token. Pages, logs and the audit log show only the host.

- **Rights.** Before every message it reads the list of hosts, the switches, the person's rights and the policy again. Removing a host ends its webhooks at once and without another request. If the access is gone, the receiver gets one last message that says so, without the workspace. A webhook for all workspaces ends when the agent may not see any. Until then it moves on past hidden events, as [described above](#4-events). While some of its access only waits for a new browser sign-in, a webhook for all workspaces keeps its place and sends nothing at all. One for a single workspace waits only for that one. A renewal succeeds in the meantime without a hint, while polling answers with the reason.
- **Changes.** A change of access usually counts within a second, or within a minute if the signal for it was lost. A webhook can outlast a switch that is turned off and on again in that time.
- **Workspace.** A webhook for one workspace stays with it when it is renamed. A renewal with the old name ends it. If another workspace has that name by then, the agent gets a new webhook under its rights there.
- **Order.** An event is sent again until the receiver answers with a success, always with the same ID. Only then follows the next one. `410` and `413` drop that one event. A receiver can get an event twice and has to compare the ID.
- **Failures.** Terroir waits 5 seconds, 30 seconds, 2 minutes and 5 minutes. After the fifth failure in a row it pauses until the agent renews the webhook, and then continues where it stopped. An answer has to arrive within 5 seconds.
- **Lifetime.** A webhook lasts 30 minutes and the agent renews it. An agent that is gone leaves nothing behind. Terroir does not hear of a sign-in that ends in Cloudflare. The agent can renew for the 15 minutes of its token at most, so its webhooks end within 45.
- **Gaps.** If events older than seven days were lost, the receiver gets a message that says so.
- **Limits.** A person's agents can have 20 webhooks and add or renew 30 a minute.

Adding and ending a webhook and every event are recorded like a tool call. The last message has no record of its own. The receiver's answer is never stored or shown, only its status code, so a webhook cannot be used to read from a host.

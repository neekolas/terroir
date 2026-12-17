# 06 — Browser navigation, live views and verification

A tab uses three paths. **Authenticated HTTP** supplies records and accepts decisions. **One organization socket** tells the tab when to read again. **A separate run socket** streams bytes for the visible plan or apply. Check the run status to learn whether an operation succeeded.

The [v1 contracts](09-implementation-contracts.md) govern authorization and recovery. The [state machines](10-state-machines.md) describe the durable decisions behind these views. For the CLI wire format, see the [Terraform client contract](../research/terraform-client-contract.md).

## 1. Frontend real-time sync architecture

### 1.1 Application runtime and build

[Vite builds the React client](../../apps/web/vite.config.ts) into `apps/web/dist/client`. The [control plane build](../../apps/control-plane/vite.config.ts) uses that directory for static assets and checks for an entry page in production. The [Worker configuration](../../apps/control-plane/cloudflare.config.ts) enables single-page fallback and routes `/api/*`, `/.well-known/*`, `/oauth/*`, `/signed/*`, `/internal/*` and `/ws/*` to the Worker first. A direct visit to a workspace URL loads the shell, then the browser resolves the record.

The [edge policy in chapter 09](09-implementation-contracts.md) requires Cloudflare Access for the UI, assets, browser APIs, WebSocket upgrades and CLI consent page. The [request handler](../../apps/control-plane/src/index.ts) checks the configured origin for browser mutations and socket upgrades. [Authentication](../../apps/control-plane/src/identity/credentials.ts) verifies the Access assertion and resolves the active user.

Browser API calls use `/api/internal/*`. The router maps its `v2` and `admin` paths onto shared handlers while retaining the original authentication boundary. Stock clients use their own Bearer routes.

### 1.2 What each connection carries

| Path | Data and authority | Refresh behavior |
| --- | --- | --- |
| `GET /api/internal/session` | Principal, organization, bootstrap status | User ID, owner flag or organization role changes remount the shell. |
| `/api/internal/v2/*` and other internal browser endpoints | Server-filtered resources, permissions, available actions and mutation results | The active view refetches after changes, on focus and every 30 seconds. Run detail also polls every four seconds. |
| `/ws/org` | A sequence number and a signal to refresh | [OrgHubDO](../../apps/control-plane/src/events.ts) sends an initial `resync`, then `change` notifications. Entity contents and names stay off this channel. |
| `/ws/runs/:id/:phase?offset=N` | Framed bytes for one run and phase | [RunDO](../../apps/control-plane/src/runs/log-socket.ts) checks access independently. Signed HTTP can resume from the same byte. |

### 1.3 Directory and snapshots

[The browser data layer](../../apps/web/src/api.ts) creates two session-local TanStack DB collections keyed by ID. It pages through visible workspaces and projects, reconciles their rows and left-joins on project ID. The directory can display a workspace even when its project row is absent. Owners request `include=current-run` to populate summary statuses. The [directory response](../../apps/control-plane/src/directory/resources.ts) checks which relationships the caller may see.

Run history, state versions, settings, variables and audit events use view-specific HTTP reads. The shared list reader requests pages of 100 and follows the server’s next page up to the caller’s limit. State history and staged checkpoints have separate controls for loading earlier pages. Raw log bytes stay out of the directory.

The [console variables API](../../apps/control-plane/src/variables.ts) rechecks permissions on every page request. The view keeps the previous page and its ETag in memory. The tag includes the caller ID, scope, authorized rows and pagination metadata. An unchanged page returns 304 without another `var.read` event. Sending data still records a read. These conditional reads are specific to the browser. The public API audits each list response.

The middleware starts a D1 session with `first-primary`. Resource handlers also consult the owning actors. The hub completes authorization checks and sends for one sequence before assigning the next. Concurrent changes can share the next refresh. A sequence number orders notifications within the organization. It carries no D1 bookmark, grant or transaction snapshot across requests. A page assembled from multiple requests can span changes.

### 1.4 Sync and authorization changes

The [sync reducer](../../apps/web/src/sync.ts) tracks a connection phase, a generation and, while connected, the last sequence number. A generation identifies one set of mounted views and reads. See also the [browser transition guide](../../apps/web/README.md).

| Event | Effect |
| --- | --- |
| Open tab | Start in `connecting`. If the first watermark stalls for five seconds, close the socket and use HTTP while reconnecting. |
| Receive `resync` or a forward sequence gap | Enter `snapshot` with a new generation. Unmount old views and dialogs, abort reads and load a fresh session and directory. Even the same watermark on reconnect starts a new generation. |
| Directory ready | Only the current generation in `snapshot` can enter `live`. The badge describes directory sync. Individual panels can still be loading or unavailable. |
| Receive the next sequence | Advance the watermark and batch refreshes over 200 ms. Duplicate and older sequences are ignored. A malformed notification causes a reconnect. |
| Transport lost | Enter `reconnecting`, retain the generation, and continue HTTP refreshes. Retry after one second, doubling up to 30 seconds. A new watermark resets the delay. |
| Organization socket closes with 4003, browser API returns 401, or session returns 403 | Enter `denied`. Tear down views, polling and reconnect attempts. Late events cannot restore the session. Reload to sign in. |

Each mounted read has its own `idle → reading → idle` cycle. A refresh during a request marks it `invalidated`. Skip one superseded success and enter `following` with a new request. Further refreshes move it to `queued`. Publish the follow-up even when queued, then start one more read for the queued refreshes. Each subscription makes progress within two completed reads and has at most one in flight. Errors replace old data immediately. Session results also publish immediately so a role loss cannot be skipped. Disposal aborts the request and ignores late completions.

The [token page](../../apps/web/src/access.tsx) keeps a single pending creation or one-time result in tab memory across generations. Reconnecting or a failed session check hides the value. A verified session can reveal it again only on the same page with the same organization, principal ID, owner flag and role. Dismissal, navigation, denial or a change in any of those fields discards the result and any pending request’s right to display it. The client never replays the creation request. Other dialogs close on a generation change. Refreshing a page title or resolving the directory leaves the command palette open.

The hub revalidates each identity before sending a change and on a heartbeat. A person can lose workspace access and remain an active organization member. Refetched lists then remove hidden rows. A denied detail read replaces its data with an error. A denied mutation refreshes the views.

The log socket rechecks the workspace grant and session expiry on its own heartbeat and before releasing another batch. A 4003 on this socket clears the displayed log and stops automatic reconnects for that reader. Closing the organization socket alone cannot revoke a log reader.

### 1.5 Run console and performance

[Run detail](../../apps/web/src/runs.tsx) requests the plan and apply together. An apply relationship can exist before execution. The console follows an active apply and uses its start timestamp to stay on apply after failure or cancellation. A manual tab choice takes precedence. The summary uses [phase counts and timestamps](../../apps/control-plane/src/runs/presentation.ts). Run status, stream completion and the warning about missing output are independent.

1. [Log storage](../../apps/control-plane/src/runs/log.ts) writes each accepted chunk to the artifacts bucket and indexes its phase, sequence, starting byte, size and key in SQLite. Live and completed reads use the same index. The producer sequence is distinct from the viewer’s byte offset.
2. The [subscription](../../apps/control-plane/src/runs/log-socket.ts) moves from `ready` to `awaiting-ack` after a nonfinal binary frame of at most 64 KiB. The client acknowledges the cumulative byte offset in decimal. An exact acknowledgement allows another frame. A bad acknowledgement closes with 1008. The actor checks current run access and expiry after reading storage and before sending. A final frame ends delivery.
3. The [decoder](../../apps/web/src/log-stream.ts) moves through `start → streaming → complete`. STX and ETX count toward the byte offset but stay out of the displayed text. UTF-8 characters can span frames. An empty poll leaves the offset unchanged. A final ETX closes the stream even if the run failed.
4. On an ordinary interruption the browser retries the socket twice, then polls the same-origin [signed log endpoint](../../apps/control-plane/src/runs.ts) with `offset` and `limit`. It preserves the cursor and decoder across transports. Each [signed request](../../apps/control-plane/src/signed.ts) revalidates the principal. Keep signed paths out of logs and screenshots. Changing phases or explicitly reloading a log starts a fresh reader.

The viewer renders a virtual window of 21-pixel rows with 12 rows of overscan. It renders supported ANSI styles as text spans. **The full decoded transcript stays in browser memory.** Virtualization limits DOM work, while heap use and substring search cost grow with the transcript. Search wraps, ignores ANSI style codes and pauses Follow on a match. Jump to error searches for `Error:`. A closed run’s logs can expire while its state history remains available.

### 1.6 Decisions and user feedback

[Confirmation dialogs](../../apps/web/src/ui.tsx) freeze the reviewed inputs, prevent concurrent submissions and display the server’s error. Success refreshes active reads. A transport failure can leave the outcome unknown. Inspect the authoritative record before submitting again.

- [Review proposed changes](../../apps/web/src/plan.tsx) lets state readers open a redacted plan on demand. Show actions, moves, drift, changed top-level field names and output names. Hide quoted instance keys in the browser. Keep the original addresses on the Terraform wire. This view cannot show the values being proposed. Inspect the trusted configuration and inputs before approval.
- The [approval dialog](../../apps/web/src/runs.tsx) shows the deadline and requires a comment when configured. An eligible owner can delegate team and organization token management for one bootstrap apply. Default the checkbox to off even after a prior approval.
- [Manual release](../../apps/web/src/workspaces.tsx) shows the holder and reason. Both unlock actions submit the reviewed lock ID. If another lock replaced it, the [state handler](../../apps/control-plane/src/state.ts) rejects the stale confirmation.
- [Restore and adoption](../../apps/web/src/state.tsx) send the expected state head and a reason. Comparing versions uses a server-redacted diff. Downloading raw state is a separate privileged action.
- An uncertain apply can leave infrastructure changes without a new checkpoint. Review the receipt, state, stop evidence and outstanding credentials. Workspace admins and organization owners can acknowledge the risk and request a fresh plan, or reconcile without a retry. Bootstrap requires an organization owner. See [admission and recovery](10-state-machines.md#admission-and-recovery).

Use domain terms in headings, badges, errors and empty states. Keep internal service names and storage details out of user-facing copy. At narrow widths the [layout](../../apps/web/src/style.css) keeps the current destination and connection status visible and moves navigation into a drawer.

## 2. Routes and user flows

[The router](../../apps/web/src/main.tsx) registers `/` and a catch-all route. The shell parses path segments and dispatches to typed React components. [Resource types and relationship helpers](../../apps/web/src/api.ts) describe API data. Link destinations are strings, so TypeScript alone cannot check every deep link. Verify direct loads and redirects when changing paths.

| [Wireframe](../product/wireframes/index.html) | Browser destination | Current behavior |
| --- | --- | --- |
| 01 | `/`, `/workspaces`, `/projects/:id` | [Directory](../../apps/web/src/workspaces.tsx) with local filtering, project scope and workspace creation |
| 02 | `/workspaces/:id`, `/workspaces/:id/settings` | Connection instructions, outputs, recent runs, locks, triggers, sharing and workspace settings |
| 03 | `/runs`, `/workspaces/:id/runs`, `/workspaces/:id/runs/:runId` | [Run history and console](../../apps/web/src/runs.tsx), approval, cancellation and recovery |
| 04 | `/workspaces/:id/state` | [Version history](../../apps/web/src/state.tsx), comparisons, staged state and restore |
| 05 | `/workspaces/:id/variables`, `/variables`, `/variables/:id` | [Workspace values and sets](../../apps/web/src/variables.tsx). Effective values show inheritance. CLI overrides can still change a run. |
| 06 | `/drift` | [Drift evidence, checks and schedules](../../apps/web/src/organization.tsx). A check queues a refresh-only plan. Remediation requires a separate decision. |
| 07 | `/permissions` with `teams`, `members` and `access` tabs | [Projects, members, teams and direct grants](../../apps/web/src/access.tsx) for admins and owners |
| 08 | `/oidc` | Owner view of the managed issuer and AWS or GCP grants |
| 09 | `/github` | Owners manage caller rules and simulate claims. Activity filters the current audit page. Workspace settings show applicable project and workspace rules. |
| 10 | `/oauth/authorize` | [Standalone CLI consent](../../apps/control-plane/src/identity/oauth.ts) with an Access session and a PKCE loopback callback |
| 11 | `/general` | Organization metadata, default execution and bootstrap status |
| 12 | `/tokens` | Personal tokens and owner controls for team and organization tokens |
| 13 | `/audit` | [Audit pages](../../apps/control-plane/src/events.ts) for admins and owners. Filtering applies to the current page. |

The shell accepts `/settings/:section` for the six organization destinations and `/variable-sets` as an alias for `/variables`. Name-based workspace links resolve against the current organization. A project-qualified link also checks the relationship. `/app/:org/workspaces/:name` and `/app/:org/:name/runs/:runId` support external links. `/runs/:runId` resolves the authorized workspace before redirecting. The run detail checks that relationship again.

Open the command palette with **⌘K**, **Ctrl+K** or the search button. Arrow keys move selection, Enter chooses the result and Escape closes the dialog. A full run ID uses the direct run route even outside recent history. Suggestions use the latest visible run per workspace and up to ten recent runs in the active workspace. Search for a workspace name with **queue**, **lock**, **unlock** or **check drift** to open the same confirmation used on its page. The server checks every action again.

## 3. Self-hosting boundaries

[Chapter 07](07-bootstrap-and-terraform-module.md) covers deployment responsibilities. Use the [installation guide](../../infra/bootstrap/README.md) for provisioning, cutover, verification and releases. The General page reports status. Verify the migration receipt and state head before resuming writes. An organization owner approves bootstrap applies.

### 3.4 Phase 3 — Break-Glass R2 SSE-C State Recovery & Local Repair Playbook (Operator CLI / Runbook Only)

For complete lockout, follow [the operator procedure](../../infra/bootstrap/README.md#lockout) and [offline recovery guide](../../apps/cli/README.md). Keep writers fenced and recover into a protected local copy. The browser has no offline key or lockout recovery screen.

## 4. Integration and release validation

Follow the [verification plan](../sprint/testing.md) and [ways of working](../sprint/ways-of-working.md). The orchestrator selects expensive checks at milestones. Preserve an upstream assertion when adapting its fixture and report adapted cases separately. Keep disposable browser drivers, screenshots and generated data out of the repository.

| Evidence | What to check |
| --- | --- |
| [Sync properties](../../apps/web/src/sync.test.ts) and [stream properties](../../tests/log-stream.test.ts) | Generate gaps, duplicates, refresh bursts, late completions, denied sessions, torn UTF-8 and empty polls. These tests exercise reducers and decoding. |
| Local browser and [isolated stack](../../tools/local.ts) | Load deep links, exercise keyboard and small-screen controls, interrupt both transports and change a grant from another tab. Verify that a stale dialog cannot release a replacement lock. Check that a failed apply opens its own diagnostics. |
| Selected hosted checks | Verify actual Access policy, browser consent and permission changes with a live socket on the disposable deployment. Record hosted observations separately from local checks. |
| [Final baseline](../sprint/testing.md#required-final-performance-baseline) | Use 100 workspaces, ten viewers, five concurrent plans and a 50,000-line log. Measure cold and warm behavior separately. Reconnect half the viewers and compare complete bytes. Record search latency, long tasks, heap and frame gaps alongside correctness. |

Keep a permanent test when a realistic regression produces a reproducible failure and existing coverage misses it. The benchmark establishes a baseline. Incorrect results, missing output, unauthorized data or hangs block validation. No latency threshold applies.

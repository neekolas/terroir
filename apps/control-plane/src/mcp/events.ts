import type { McpServer } from "@modelcontextprotocol/server";
import {
  EventsError,
  EventsExtension,
  type EventsOptions,
} from "@modelcontextprotocol/server/ext/events";
import * as z from "zod";
import { followRunEvents, recordAgentCall, webhooks, type RunEventType } from "../events";
import type { Env, Principal } from "../platform";
import { webhookHost } from "../webhooks/address";
import { lifetimeMs } from "../webhooks/actor";
import { listedHost, post } from "../webhooks/post";
import { occurrence, visibleEvents, type Filter } from "./feed";
import { workspaceName } from "./tools";
import { renewal, settingsUrl, unseen, workspaceId, type Session } from "./view";

const about: Record<RunEventType, string> = {
  "run.created": "Someone or something started a run.",
  "run.needs_approval": "The plan of a run waits for a decision.",
  "run.failed":
    "A plan or an apply failed. A failed apply may have changed part of the infrastructure. get_run returns the error.",
  "run.completed":
    "A run was applied, found nothing to change, or was canceled or discarded, or a plan-only run finished.",
  "workspace.drift_detected":
    "A drift check found changes that were made outside Terraform. The run is that check.",
};
const workspace = workspaceName
  .optional()
  .describe("Name of one workspace. Without it, all workspaces that you may see.");
const filters = {
  workspace,
  skip_plan_only: z
    .boolean()
    .optional()
    .describe(
      "Leave out runs that can never apply, such as drift checks. Drift still arrives as workspace.drift_detected.",
    ),
};
const payload = z.object({
  run: z.string().describe("ID of the run. get_run returns the rest."),
  workspace_id: z.string(),
});

// A lost signal delays an event until the next check, and never loses it.
const checkMs = 60_000;
const retryMs = 5_000;
// Many events at once cause one check.
const pauseMs = 1_000;
// The agent connects again and continues from its cursor. One request may query
// D1 1,000 times, and each check does so at least twice.
const connectionMs = 60 * 60_000;
const checksPerConnection = 400;

// Tells an open connection when to look again.
class Signal {
  private socket: WebSocket | null = null;
  private news = false;
  private checked = 0;
  private wake?: () => void;
  constructor(
    private env: Env,
    private agent: Principal,
    private ended: AbortSignal,
  ) {
    ended.addEventListener("abort", () => {
      this.socket?.close(1000);
      this.notice();
    });
  }
  notice() {
    this.news = true;
    this.wake?.();
  }
  async connect() {
    const socket = await followRunEvents(this.env, this.agent);
    if (!socket) return false;
    if (this.ended.aborted) socket.close(1000);
    this.socket = socket;
    socket.addEventListener("message", () => this.notice());
    socket.addEventListener("close", ({ code }) => {
      this.socket = null;
      if (code === 4003) this.notice();
      else setTimeout(() => this.notice(), retryMs);
    });
    return true;
  }
  // Every signal since the last call counts, also one during the read between.
  async next(failed: boolean) {
    if (!this.socket) await this.connect().catch(() => false);
    if (!this.news) {
      const ms = failed || !this.socket ? retryMs : checkMs;
      let timer;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        timer = setTimeout(resolve, ms);
      });
      clearTimeout(timer);
    }
    const pause = this.checked + pauseMs - Date.now();
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
    this.news = false;
    this.checked = Date.now();
  }
}

type Arguments = { workspace?: string; skip_plan_only?: boolean };

// One request serves one subscription, so this keeps nothing between requests.
export function runEvents(
  s: Session,
  { offersWebhooks, disconnect }: { offersWebhooks: boolean; disconnect: () => void },
) {
  const { env, agent } = s;
  const hooks = webhooks(env);
  let signal: Signal | undefined;
  let failed = false;
  let more = false;
  let checks = 0;
  let selected: string | undefined;
  // How far an open connection has read, and the cursor that the agent has. It
  // reads after every run event, and a heartbeat holds the cursor. So a cursor
  // that moves without an event would tell about hidden ones.
  let place: string | null = null;
  let told: string | null | undefined;
  // Where a new webhook starts, once it is confirmed.
  let begin: { filter: Filter; position: number } | undefined;
  let renewed = null as object | null;

  // The SDK checks a webhook, asks the receiver to confirm it and hands it over.
  // Everything after that happens in AgentWebhooksDO.
  const sending: EventsOptions = {
    webhookTtlMs: lifetimeMs,
    webhookSender: ({ url, headers, body }) => post(env, url, headers, body),
    webhookStore: {
      async get(id) {
        const webhook = await hooks.load(id, agent.id);
        if (!webhook) return undefined;
        const { person, type, args, filter, ...rest } = webhook;
        // The name can belong to another workspace now. Then this is a new webhook.
        const name = args.workspace;
        if (name && (await workspaceId(env, name)) !== filter.workspaceId) {
          await hooks.cancel(id, agent.id);
          return undefined;
        }
        return { ...rest, principal: person, name: type, arguments: args };
      },
      async put(record) {
        if (begin) {
          const { filter, position } = begin;
          if ((await hooks.add(record, agent, filter, position)) === "added") return;
          throw new EventsError(
            "resourceExhausted",
            `Agents of ${agent.name} have too many webhooks. They can remove some at ${settingsUrl(env)}.`,
          );
        }
        renewed = await hooks.renew(record);
        if (!renewed) throw new EventsError("notFound", "Webhook not found");
      },
      delete: (id) => hooks.cancel(id, agent.id),
      // Only for events that the SDK sends by itself.
      async *listByName() {},
    },
  };
  const extension = new EventsExtension({
    getPrincipal: () => agent.id,
    defaultNextPollMs: 15_000,
    checkIntervalMs: 1,
    onerror: (e) => console.error("Agent events failed", e.name),
    ...(offersWebhooks && sending),
  });
  // Runs before the SDK sends anything to the address.
  function guard(server: McpServer) {
    server.server.use("events/subscribe", async (request, ctx, next) => {
      const { delivery } = (request.params ?? {}) as { delivery?: { url?: unknown } };
      const url = String(delivery?.url);
      const host = await listedHost(env, url);
      if (!host) {
        await recordAgentCall(env, agent, "webhook_added", webhookHost(url) ?? "invalid address", {
          status: 403,
        });
        throw new EventsError(
          "forbidden",
          `Terroir may not send webhooks to this address. An admin can allow its host at ${settingsUrl(env)}. It has to be a public host name with https on the standard port.`,
        );
      }
      if (!(await hooks.admit(agent.id)))
        throw new EventsError("resourceExhausted", "Too many requests. Try again in a minute.");
      try {
        const result = await next(request, ctx);
        return renewed ? { ...(result as object), ...renewed } : result;
      } catch (e) {
        // The receiver got a request, but it did not confirm the webhook.
        if (e instanceof EventsError && e.kind === "callbackEndpointError")
          await recordAgentCall(env, agent, "webhook_added", host, { status: 502 });
        throw e;
      }
    });
  }

  const record = (type: RunEventType, status: number) =>
    recordAgentCall(env, agent, "events", type, { status, workspaceId: selected || undefined });
  const refusals = {
    agent: () =>
      new EventsError(
        "forbidden",
        `Agents of ${agent.name} are turned off. They or an admin can turn them on at ${settingsUrl(env)}.`,
      ),
    "sign-in": () => new EventsError("forbidden", renewal(s) + " Then continue from your cursor."),
    workspace: () =>
      new EventsError(
        "notFound",
        selected === undefined
          ? `Agents of ${agent.name} may not see any workspace. They can change that at ${settingsUrl(env)}.`
          : unseen(s, "Workspace"),
      ),
  };
  async function read(
    type: RunEventType,
    args: Arguments,
    cursor: string | null,
    limit: number,
    since?: string,
  ) {
    // An unknown name costs as much time as a hidden workspace.
    if (args.workspace) selected ??= (await workspaceId(env, args.workspace)) ?? "";
    const filter: Filter = { workspaceId: selected, skipPlanOnly: args.skip_plan_only, since };
    const page = await visibleEvents(env, agent, type, filter, cursor, limit);
    if ("refused" in page) {
      await record(type, page.refused === "workspace" ? 404 : 403);
      throw refusals[page.refused]();
    }
    // Nothing leaves without a record. An idle connection adds none.
    if (cursor === null || page.events.length) await record(type, 200);
    return { ...page, filter };
  }

  for (const [name, description] of Object.entries(about)) {
    const type = name as RunEventType;
    extension.registerEvent(type, {
      description,
      inputSchema: z.strictObject(type === "workspace.drift_detected" ? { workspace } : filters),
      payloadSchema: payload,
      async check({ mode, signal: ended, maxEvents = 100, maxAgeMs }, args, cursor) {
        // The SDK would go on to look for events. The webhook is already stored.
        if (mode === "webhook" && (begin || renewed)) return new Promise<never>(() => {});
        try {
          // The first answer confirms the connection, so only later ones wait.
          if (mode === "push" && signal) {
            if (++checks > checksPerConnection) {
              disconnect();
              return { events: [], cursor };
            }
            if (!more) await signal.next(failed);
            if (ended.aborted) return { events: [], cursor };
          } else if (mode === "push") {
            signal = new Signal(env, agent, ended);
            if (!(await signal.connect())) {
              await record(type, 429);
              throw new EventsError(
                "resourceExhausted",
                `Agents of ${agent.name} have too many open event connections.`,
              );
            }
            const expiry = Number(agent.scope!.slice("access:".length)) * 1000;
            setTimeout(disconnect, Math.min(connectionMs, expiry - Date.now() - 1000));
          }
          if (mode === "webhook") {
            // The SDK applies this only to events that it sends by itself.
            const since =
              maxAgeMs === undefined
                ? undefined
                : new Date(Math.max(0, Date.now() - maxAgeMs)).toISOString();
            const { filter, start, truncated } = await read(type, args, cursor, 1, since);
            begin = { filter, position: start };
            return { events: [], cursor: String(start), truncated };
          }
          const from = cursor === told ? place : cursor;
          const page = await read(type, args, from, Math.min(maxEvents, 100));
          failed = false;
          more = page.hasMore;
          place = page.cursor;
          const { events, truncated, hasMore } = page;
          const quiet = cursor !== null && !events.length && !truncated;
          told = mode === "push" && quiet ? cursor : place;
          return { events: events.map(occurrence), cursor: told, truncated, hasMore };
        } catch (e) {
          failed = true;
          more = false;
          if (e instanceof EventsError) throw e;
          console.error("Agent events failed", (e as Error).name);
          throw new Error("Internal error. Try again.");
        }
      },
    });
  }
  return { events: extension, guard };
}

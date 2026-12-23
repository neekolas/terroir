import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";
import * as z from "zod";
import { followRunEvents, readRunEvents, recordAgentCall, type RunEventType } from "../events";
import { revalidate, visibility } from "../identity";
import type { Env, Principal } from "../platform";
import { workspaceName } from "./tools";
import { settingsUrl, unseen, workspaceId, type Session } from "./view";

const about: Record<RunEventType, string> = {
  "run.created": "Someone or something started a run.",
  "run.needs_approval": "The plan of a run waits for a decision.",
  "run.failed":
    "A plan or an apply failed. A failed apply may have changed part of the infrastructure. get_run returns the error.",
  "run.completed": "A run was applied, found nothing to change, or was canceled or discarded.",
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
// The agent connects again and continues from its cursor.
const connectionMs = 60 * 60_000;

type Filter = { workspaceId?: string; skipPlanOnly?: boolean };

// The only place that decides which events an agent gets. The rights are read
// after the events, so nothing is sent that was taken away in between.
async function visibleEvents(
  env: Env,
  agent: Principal,
  type: RunEventType,
  filter: Filter,
  after: string | null,
  limit: number,
) {
  const page = await readRunEvents(env, { type, after, limit, ...filter });
  const [live, { workspacePermissions }] = await Promise.all([
    revalidate(env, agent),
    visibility(env, agent),
  ]);
  if (!live) return { refused: "agent" as const };
  const sees = (id: string) => !!workspacePermissions.get(id)?.has("runs:read");
  if (filter.workspaceId && !sees(filter.workspaceId)) return { refused: "workspace" as const };
  return { ...page, events: page.events.filter((event) => sees(event.workspace)) };
}

// Tells an open connection when to look again.
class Signal {
  private socket: WebSocket | null = null;
  private news = false;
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
    this.news = false;
  }
}

// One request serves one subscription, so this keeps nothing between requests.
export function runEvents(s: Session, disconnect: () => void) {
  const { env, agent } = s;
  const extension = new EventsExtension({
    getPrincipal: () => agent.id,
    defaultNextPollMs: 15_000,
    checkIntervalMs: 1,
    onerror: (e) => console.error("Agent events failed", e.name),
  });
  let signal: Signal | undefined;
  let failed = false;
  let more = false;
  let selected: string | undefined;

  async function refuse(status: 403 | 404, type: string): Promise<never> {
    await recordAgentCall(env, agent, "events", type, { status, workspaceId: selected });
    throw status === 403
      ? new EventsError(
          "forbidden",
          `Agents of ${agent.name} are turned off. They or an admin can turn them on at ${settingsUrl(env)}.`,
        )
      : new EventsError("notFound", unseen(s, "Workspace"));
  }
  async function read(
    type: RunEventType,
    args: { workspace?: string; skip_plan_only?: boolean },
    cursor: string | null,
    limit: number,
  ) {
    if (args.workspace && !selected) {
      selected = (await workspaceId(env, args.workspace)) ?? undefined;
      if (!selected) return refuse(404, type);
    }
    const filter = { workspaceId: selected, skipPlanOnly: args.skip_plan_only };
    const page = await visibleEvents(env, agent, type, filter, cursor, limit);
    if ("refused" in page) return refuse(page.refused === "agent" ? 403 : 404, type);
    // Nothing leaves without a record. An idle connection adds none.
    if (cursor === null || page.events.length)
      await recordAgentCall(env, agent, "events", type, { status: 200, workspaceId: selected });
    return page;
  }

  for (const [name, description] of Object.entries(about)) {
    const type = name as RunEventType;
    extension.registerEvent(type, {
      description,
      inputSchema: z.strictObject(type === "workspace.drift_detected" ? { workspace } : filters),
      payloadSchema: payload,
      async check({ mode, signal: ended, maxEvents = 100 }, args, cursor) {
        try {
          // The first answer confirms the connection, so only later ones wait.
          if (mode === "push" && signal) {
            if (!more) await signal.next(failed);
            if (ended.aborted) return { events: [], cursor };
          } else if (mode === "push") {
            signal = new Signal(env, agent, ended);
            if (!(await signal.connect()))
              throw new EventsError(
                "resourceExhausted",
                `Agents of ${agent.name} have too many open event connections.`,
              );
            const expiry = Number(agent.scope!.slice("access:".length)) * 1000;
            setTimeout(disconnect, Math.min(connectionMs, expiry - Date.now() - 1000));
          }
          const page = await read(type, args, cursor, Math.min(maxEvents, 100));
          failed = false;
          more = page.hasMore;
          return {
            ...page,
            events: page.events.map(({ at, run, workspace }) => ({
              eventId: type + "." + run,
              timestamp: at,
              data: { run, workspace_id: workspace },
            })),
          };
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
  return extension;
}

import { readRunEvents, type RunEvent, type RunEventType } from "../events";
import { visibility } from "../identity";
import type { Env, Principal } from "../platform";

export type Filter = {
  workspaceId?: string;
  skipPlanOnly?: boolean;
  // Leaves out what is older than this time.
  since?: string;
};
type Refusal = { refused: "agent" | "sign-in" | "workspace" };
type Page = {
  events: RunEvent[];
  // Where this page begins, after everything that is gone.
  start: number;
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
};

const rowsPerRead = 1000;

// The only place that decides which events an agent gets, for every way to
// deliver them. The rights are read after the events, so nothing is sent that
// was taken away in between. An answer is full, has more or misses some only
// because of events that the agent may see. A webhook outlives the request that
// created it, so it passes `continuing`. Everything but the end of the sign-in
// still counts.
export async function visibleEvents(
  env: Env,
  agent: Principal,
  type: RunEventType,
  filter: Filter,
  after: string | null,
  limit: number,
  continuing = false,
): Promise<Page | Refusal> {
  const { workspaceId } = filter;
  let events: RunEvent[] = [];
  let first: Awaited<ReturnType<typeof readRunEvents>> | undefined;
  for (;;) {
    const page = await readRunEvents(env, { type, after, limit: rowsPerRead, ...filter });
    const { live, workspacePermissions, signInEnded } = await visibility(env, agent, continuing);
    if (!live) return { refused: "agent" };
    const seen = new Set<string>();
    for (const [id, rights] of workspacePermissions) if (rights.has("runs:read")) seen.add(id);
    const covered =
      workspaceId === undefined ? !!seen.size && !signInEnded.size : seen.has(workspaceId);
    // Moving on now would lose what happens until the person signs in again. An
    // agent gets this answer also for a hidden workspace and a missing one.
    const waits =
      continuing && workspaceId !== undefined ? signInEnded.has(workspaceId) : !!signInEnded.size;
    if (!covered) return { refused: waits ? "sign-in" : "workspace" };
    const visible = ({ workspace }: { workspace: string }) => seen.has(workspace);
    first ??= page;
    // Again for the pages before, because rights can end between two pages.
    events = [...events, ...page.events].filter(visible);
    const hasMore = events.length > limit;
    if (hasMore) events.length = limit;
    if (hasMore || !page.hasMore) {
      const gone = first.gone.filter(visible).map(({ seq }) => seq);
      return {
        events,
        start: Math.max(first.start, ...gone),
        cursor: hasMore ? String(events[limit - 1].seq) : page.cursor,
        truncated: first.unknown || !!gone.length,
        hasMore,
      };
    }
    after = page.cursor;
  }
}

// The same run and type always have the same ID, so an agent can tell a repeat.
export const occurrence = ({ type, at, run, workspace }: RunEvent) => ({
  eventId: type + "." + run,
  timestamp: at,
  data: { run, workspace_id: workspace },
});

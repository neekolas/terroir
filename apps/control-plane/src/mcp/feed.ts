import { readRunEvents, type RunEvent, type RunEventType } from "../events";
import { visibility } from "../identity";
import type { Env, Principal } from "../platform";

export type Filter = { workspaceId?: string; skipPlanOnly?: boolean };
type Refusal = { refused: "agent" | "sign-in" | "workspace" };
type Page = { events: RunEvent[]; cursor: string; truncated: boolean; hasMore: boolean };

const rowsPerRead = 1000;

// The only place that decides which events an agent gets. The rights are read
// after the events, so nothing is sent that was taken away in between. An
// answer is full, has more or misses some only because of events that the agent
// may see.
export async function visibleEvents(
  env: Env,
  agent: Principal,
  type: RunEventType,
  filter: Filter,
  after: string | null,
  limit: number,
): Promise<Page | Refusal> {
  const { workspaceId } = filter;
  let events: RunEvent[] = [];
  let first: Awaited<ReturnType<typeof readRunEvents>> | undefined;
  for (;;) {
    const page = await readRunEvents(env, { type, after, limit: rowsPerRead, ...filter });
    const { live, workspacePermissions, signInEnded } = await visibility(env, agent);
    if (!live) return { refused: "agent" };
    const sees = (id: string) => !!workspacePermissions.get(id)?.has("runs:read");
    const covered = workspaceId === undefined ? !signInEnded.size : sees(workspaceId);
    // Moving on now would lose what happens until the person signs in again.
    // A hidden workspace and a missing one get this answer too.
    if (!covered) return { refused: signInEnded.size ? "sign-in" : "workspace" };
    const visible = ({ workspace }: { workspace: string }) => sees(workspace);
    first ??= page;
    // Again for the pages before, because rights can end between two pages.
    events = [...events, ...page.events].filter(visible);
    const hasMore = events.length > limit;
    if (hasMore) events.length = limit;
    if (hasMore || !page.hasMore) {
      const cursor = hasMore ? String(events[limit - 1].seq) : page.cursor;
      const truncated = first.unknown || first.gone.some(visible);
      return { events, cursor, truncated, hasMore };
    }
    after = page.cursor;
  }
}

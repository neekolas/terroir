import { readRunEvents, type RunEvent, type RunEventType } from "../events";
import { visibility } from "../identity";
import type { Env, Principal } from "../platform";

export type Filter = { workspaceId?: string; skipPlanOnly?: boolean };
type Refusal = { refused: "agent" | "sign-in" | "workspace" };
type Page = { events: RunEvent[]; cursor: string; truncated: boolean; hasMore: boolean };

const rowsPerRead = 1000;

// The only place that decides which events an agent gets. The rights are read
// after the events, so nothing is sent that was taken away in between. The
// answer is full, or has more, only because of events that the agent may see.
export async function visibleEvents(
  env: Env,
  agent: Principal,
  type: RunEventType,
  filter: Filter,
  after: string | null,
  limit: number,
): Promise<Page | Refusal> {
  const events: RunEvent[] = [];
  let truncated = false;
  for (;;) {
    const page = await readRunEvents(env, { type, after, limit: rowsPerRead, ...filter });
    const { live, workspacePermissions, signInEnded } = await visibility(env, agent);
    if (!live) return { refused: "agent" };
    const { workspaceId } = filter;
    // Moving on now would lose what happens until the person signs in again.
    if (workspaceId ? signInEnded.has(workspaceId) : signInEnded.size)
      return { refused: "sign-in" };
    const sees = (id: string) => !!workspacePermissions.get(id)?.has("runs:read");
    if (workspaceId !== undefined && !sees(workspaceId)) return { refused: "workspace" };
    events.push(...page.events.filter(({ workspace }) => sees(workspace)));
    truncated ||= page.truncated;
    if (events.length > limit) {
      events.length = limit;
      return { events, cursor: String(events[limit - 1].seq), truncated, hasMore: true };
    }
    if (!page.hasMore) return { events, cursor: page.cursor, truncated, hasMore: false };
    after = page.cursor;
  }
}

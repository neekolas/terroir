// One phase receipt. Sending consumes it, even if the reply never arrives.
// Completion and cancellation belong to the enclosing run.
export type DispatchState =
  | { stage: "queued" }
  | { stage: "granted" | "deferred"; grantedAt: number }
  | { stage: "preparing"; grantedAt: number; preparingAt: number }
  | { stage: "bound"; grantedAt: number; preparingAt: number; startedAt: number }
  | { stage: "sent"; startedAt: number };

export type DispatchEvent = "grant" | "prepare" | "defer" | "resume" | "bind" | "send";

const preparationLimit = 3 * 60_000;

// The workspace owns the first grant, including when its reply is lost.
export function grantDeadline(grantedAt: number) {
  return grantedAt + 2 * 60 * 60_000;
}

export function dispatchDeadline(state: DispatchState, timeoutMinutes: number): number {
  const execution = timeoutMinutes * 60_000;
  switch (state.stage) {
    case "queued":
      return Infinity;
    case "granted":
    case "deferred":
      return grantDeadline(state.grantedAt);
    case "preparing":
    case "bound":
      return Math.min(
        grantDeadline(state.grantedAt),
        state.preparingAt + preparationLimit,
        state.stage === "bound" ? state.startedAt + execution : Infinity,
      );
    case "sent":
      return state.startedAt + execution;
  }
}

// Only the Workflow can claim a grant. Only the alarm can resume a deferral.
// Neither a deferral nor a replay renews the original grant.
export function nextDispatch(
  state: DispatchState,
  event: DispatchEvent,
  now: number,
  timeoutMinutes: number,
): DispatchState | null {
  if (now >= dispatchDeadline(state, timeoutMinutes)) return null;
  switch (state.stage) {
    case "queued":
      return event === "grant" ? { stage: "granted", grantedAt: now } : null;
    case "granted":
    case "deferred":
      if (event !== (state.stage === "granted" ? "prepare" : "resume")) return null;
      return { stage: "preparing", grantedAt: state.grantedAt, preparingAt: now };
    case "preparing":
      if (event === "defer") return { stage: "deferred", grantedAt: state.grantedAt };
      return event === "bind" ? { ...state, stage: "bound", startedAt: now } : null;
    case "bound":
      return event === "send" ? { stage: "sent", startedAt: state.startedAt } : null;
    case "sent":
      return null;
  }
}

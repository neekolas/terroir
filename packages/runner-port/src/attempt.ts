import type { PhaseResult, SavedPlan } from "./index.ts";

interface Recovery {
  runId: string;
  workspaceId: string;
  proof: string;
  expires: number;
}

export interface Dispatch {
  startup: number;
  dispatchedAt?: number;
  configKey: string;
  savedPlan?: SavedPlan;
  relayHash: string;
  gatewayRevision: string;
  recovery?: Recovery;
}

export type Attempt = { receiptId: string } & (
  | { status: "starting" }
  | ({ status: "dispatched" } & Dispatch)
  | { status: "finished"; result: PhaseResult }
  | { status: "stopping"; force: boolean; recovery?: Recovery }
  | { status: "stopped" }
);

export type AttemptEvent =
  | { type: "claim" }
  | { type: "dispatch"; inputs: Dispatch }
  | { type: "finish"; result: PhaseResult }
  | { type: "stop"; force: boolean; now: number }
  | { type: "stopped" };

// A null transition has no effect and grants no permission for side effects.
// In particular, dispatch is consumed *before* the request leaves RunnerDO.
export function advanceAttempt(
  current: Attempt | undefined,
  receiptId: string,
  event: AttemptEvent,
): Attempt | null {
  if (current && current.receiptId !== receiptId) return null;
  switch (event.type) {
    case "claim":
      return current ? null : { receiptId, status: "starting" };
    case "dispatch":
      return current?.status === "starting"
        ? { receiptId, status: "dispatched", ...event.inputs }
        : null;
    case "finish":
      if (
        current?.status === "dispatched" ||
        (current?.status === "starting" && !event.result.started && event.result.exitCode !== 0)
      )
        return { receiptId, status: "finished", result: event.result };
      return null;
    case "stop": {
      // Cancellation can race the initial claim. Keep a tombstone either way.
      if (!current) return { receiptId, status: "stopped" };
      if (current.status === "finished" || current.status === "stopped") return current;
      const force = event.force || (current.status === "stopping" && current.force);
      const permit = !force && current.status !== "starting" ? current.recovery : undefined;
      const recovery = permit
        ? { ...permit, expires: Math.min(permit.expires, event.now + 5 * 60_000) }
        : undefined;
      return { receiptId, status: "stopping", force, recovery };
    }
    case "stopped":
      return current?.status === "stopping" ? { receiptId, status: "stopped" } : null;
  }
}

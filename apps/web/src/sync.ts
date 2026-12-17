// Generations own all session-bound reads. A replacement generation must
// acquire its own snapshots even if the sequence number hasn't changed.
export type SyncState =
  | { phase: "connecting" | "reconnecting" | "denied"; generation: number }
  | { phase: "snapshot" | "live"; generation: number; seq: number };

export const initialSync: SyncState = { phase: "connecting", generation: 0 };
export type SyncEvent =
  | { type: "resync" | "change"; seq: number }
  | { type: "ready"; generation: number }
  | { type: "disconnect" | "denied" };

export function syncFrame(data: unknown): SyncEvent | undefined {
  if (typeof data !== "string") return;
  try {
    const { type, seq } = JSON.parse(data);
    if ((type === "resync" || type === "change") && Number.isSafeInteger(seq) && seq >= 0)
      return { type, seq };
  } catch {
    // The transport must reconnect for a new watermark.
  }
}

export function transition(state: SyncState, event: SyncEvent): SyncState {
  if (state.phase === "denied") return state;
  const { generation } = state;
  switch (event.type) {
    case "denied":
      return { phase: "denied", generation: generation + 1 };
    case "disconnect":
      return { phase: "reconnecting", generation };
    case "ready":
      return state.phase === "snapshot" && generation === event.generation
        ? { ...state, phase: "live" }
        : state;
    case "resync":
      return { phase: "snapshot", generation: generation + 1, seq: event.seq };
    case "change":
      if (!("seq" in state) || event.seq <= state.seq) return state;
      if (event.seq === state.seq + 1) return { ...state, seq: event.seq };
      return { phase: "snapshot", generation: generation + 1, seq: event.seq };
  }
}

// Allow one superseded success. A queued follow-up must publish even under
// continuous refreshes. Session checks and failures must publish immediately.
export type ReadState = "idle" | "reading" | "invalidated" | "following" | "queued" | "disposed";
export function readTransition(
  state: ReadState,
  event: "refresh" | "success" | "required" | "dispose",
): { state: ReadState; start?: true; publish?: true } {
  if (state === "disposed" || event === "dispose") return { state: "disposed" };
  if (event === "refresh") {
    if (state === "idle") return { state: "reading", start: true };
    return { state: state === "following" || state === "queued" ? "queued" : "invalidated" };
  }
  if (state === "idle") return { state };
  if (state === "invalidated" && event === "success") return { state: "following", start: true };
  if (state === "invalidated" || state === "queued")
    return { state: "reading", publish: true, start: true };
  return { state: "idle", publish: true };
}

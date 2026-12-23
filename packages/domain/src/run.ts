export type RunStop = "canceled" | "force_canceled" | "discarded" | "errored";
export type RunStatus =
  | "pending"
  | "planning"
  | "planned"
  | "planned_and_saved"
  | "planned_and_finished"
  | "confirmed"
  | "applying"
  | "applied"
  | RunStop;

interface RunPolicy {
  planOnly: boolean;
  savePlan: boolean;
  autoApply: boolean;
}

interface Recovery {
  receiptId: string;
  headId: string | null;
  stopped: boolean;
  expiresAt?: number;
}

export interface RunState extends RunPolicy {
  status: RunStatus;
  phase: "plan" | "apply";
  decisionDeadline?: number;
  stop?: RunStop;
  cancelRequestedAt?: number;
  recovery?: Recovery & { retryId?: string };
}

export type RunEvent =
  | { type: "begin"; phase: RunState["phase"] }
  | { type: "plan-completed"; hasChanges: boolean; allowEmptyApply: boolean; deadline: number }
  | { type: "approve"; now: number; commentRequired: boolean; comment?: string }
  | { type: "expire"; now: number }
  | { type: "applied" }
  | { type: "stop"; reason: RunStop; now: number }
  | { type: "settled"; recovery?: Recovery }
  | { type: "verified-stop"; receiptId: string }
  | { type: "retried"; receiptId: string; retryId: string };

export function initialRun(policy: RunPolicy): RunState {
  if (Number(policy.autoApply) + Number(policy.planOnly) + Number(policy.savePlan) > 1)
    throw new Error("Incompatible run options");
  return { ...policy, phase: "plan", status: "pending" };
}

export function waiting(state: RunState) {
  return state.status === "planned" || state.status === "planned_and_saved";
}

export function terminal(state: Pick<RunState, "status">) {
  return (
    state.status === "planned_and_finished" ||
    state.status === "applied" ||
    state.status === "canceled" ||
    state.status === "force_canceled" ||
    state.status === "discarded" ||
    state.status === "errored"
  );
}

export function needsApply(state: RunPolicy, hasChanges: boolean, allowEmptyApply: boolean) {
  return !state.planOnly && (state.savePlan || hasChanges || allowEmptyApply);
}

export function forceCancelAvailableAt(state: RunState) {
  return state.cancelRequestedAt === undefined ? undefined : state.cancelRequestedAt + 30_000;
}

export function canForceCancel(state: RunState, now: number) {
  return (
    state.stop === "canceled" &&
    (state.status === "planning" || state.status === "applying") &&
    now >= (forceCancelAvailableAt(state) ?? Infinity)
  );
}

// Consume only the state and explicit event. Callers own authorization, timers,
// dispatch and release. An invalid or duplicate transition returns null.
export function nextRun(state: RunState, event: RunEvent): RunState | null {
  const { phase, status, stop, recovery } = state;
  if (terminal(state)) {
    // An interrupted run stays terminal. One fresh run may be linked after
    // the executor is stopped and the workspace accepts its recovery claim.
    if (!recovery || recovery.retryId) return null;
    if (
      event.type === "verified-stop" &&
      event.receiptId === recovery.receiptId &&
      !recovery.stopped
    )
      return { ...state, recovery: { ...recovery, stopped: true } };
    if (
      event.type === "retried" &&
      event.receiptId === recovery.receiptId &&
      recovery.stopped &&
      event.retryId
    )
      return { ...state, recovery: { ...recovery, retryId: event.retryId } };
    return null;
  }

  // Close the executor and settle the workspace before exposing a terminal
  // status. During that interval a successful result can never win the race.
  if (stop) {
    if (
      event.type === "stop" &&
      event.reason === "force_canceled" &&
      canForceCancel(state, event.now)
    )
      return { ...state, stop: "force_canceled" };
    if (event.type !== "settled" || (event.recovery && status !== "applying")) return null;
    return { ...state, status: stop, recovery: event.recovery };
  }
  switch (event.type) {
    case "stop":
      if (event.reason === "force_canceled") return null;
      if (event.reason === "canceled")
        return { ...state, stop: event.reason, cancelRequestedAt: event.now };
      if (event.reason === "discarded" && !waiting(state)) return null;
      return { ...state, stop: event.reason };
    case "begin":
      if (event.phase !== phase) return null;
      if (phase === "plan" && status === "pending") return { ...state, status: "planning" };
      if (phase === "apply" && status === "confirmed") return { ...state, status: "applying" };
      return null;
    case "plan-completed":
      if (status !== "planning") return null;
      if (!needsApply(state, event.hasChanges, event.allowEmptyApply))
        return { ...state, status: "planned_and_finished" };
      if (state.autoApply) return { ...state, phase: "apply", status: "confirmed" };
      return {
        ...state,
        phase: "apply",
        status: state.savePlan ? "planned_and_saved" : "planned",
        decisionDeadline: event.deadline,
      };
    case "approve":
      if (
        !waiting(state) ||
        !(event.now < (state.decisionDeadline ?? 0)) ||
        (event.commentRequired && !event.comment?.trim())
      )
        return null;
      return { ...state, status: "confirmed" };
    case "expire":
      if (!waiting(state) || event.now < (state.decisionDeadline ?? 0)) return null;
      return { ...state, stop: "discarded" };
    case "applied":
      return status === "applying" ? { ...state, status: "applied" } : null;
    default:
      return null;
  }
}

import type { RunStop } from "../../../packages/domain/src/run.ts";

// GitHub can miss transitions between polls. The job has its own lifecycle
// and never attempts to replay the server's state machine from snapshots.
export type Watching = "speculative" | "manual" | "automatic" | "applying";
export const incomplete = { kind: "incomplete", status: "incomplete" } as const;
export type Outcome =
  | typeof incomplete
  | { kind: "failure"; status: RunStop }
  | {
      kind: "success";
      status:
        | "planned"
        | "planned_and_saved"
        | "planned_and_finished"
        | "confirmed"
        | "apply_queued"
        | "applying"
        | "applied";
    };
type Decision = Outcome | { kind: "poll"; next: Watching } | { kind: "approve"; next: "applying" };

export function observe(watching: Watching, status: unknown, confirmable: boolean): Decision {
  switch (status) {
    case "pending":
    case "plan_queued":
    case "planning":
      return { kind: "poll", next: watching };
    case "planned":
    case "planned_and_saved":
      // An earlier confirmation may still be propagating. Never send it twice.
      if (watching === "applying") return { kind: "poll", next: watching };
      if (watching === "speculative" || !confirmable) return incomplete;
      return watching === "manual"
        ? { kind: "success", status }
        : { kind: "approve", next: "applying" };
    case "confirmed":
    case "apply_queued":
    case "applying":
      if (watching === "speculative") return incomplete;
      // A reviewer can beat the first poll. Their approval ends a manual job.
      return watching === "manual"
        ? { kind: "success", status }
        : { kind: "poll", next: "applying" };
    case "planned_and_finished":
      return watching === "applying" ? incomplete : { kind: "success", status };
    case "applied":
      return watching === "speculative" ? incomplete : { kind: "success", status };
    case "canceled":
    case "discarded":
    case "force_canceled":
    case "errored":
      return { kind: "failure", status };
    default:
      return incomplete;
  }
}

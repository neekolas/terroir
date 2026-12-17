import * as fc from "fast-check";
import { expect, test } from "vitest";
import { initialRun, nextRun, type RunEvent } from "./run";

const manual = { autoApply: false, planOnly: false, savePlan: false };
const plan = { type: "begin", phase: "plan" } as const;
const planned = {
  type: "plan-completed",
  hasChanges: true,
  allowEmptyApply: false,
  deadline: 10,
} as const;
const approved = { type: "approve", now: 9, commentRequired: true, comment: "reviewed" } as const;
const apply = { type: "begin", phase: "apply" } as const;
const applied = { type: "applied" } as const;
const cancel = { type: "stop", reason: "canceled", now: 100 } as const;
const force = { type: "stop", reason: "force_canceled", now: 30100 } as const;
const stopped = {
  type: "settled",
  recovery: { receiptId: "attempt", headId: null, stopped: false },
} as const;
const verified = { type: "verified-stop", receiptId: "attempt" } as const;
const retried = { type: "retried", receiptId: "attempt", retryId: "fresh" } as const;

test("manual approval requires a comment before expiry, even for a parked plan", () => {
  for (const savePlan of [true, false]) {
    const pending = initialRun({ ...manual, savePlan });
    const waiting = nextRun(nextRun(pending, plan)!, planned)!;
    expect(waiting.status).toBe(savePlan ? "planned_and_saved" : "planned");
    expect(nextRun(waiting, apply)).toBeNull();
    expect(nextRun(waiting, { ...approved, comment: "  " })).toBeNull();
    expect(nextRun(waiting, { ...approved, now: 10 })).toBeNull();
    const expired = nextRun(waiting, { type: "expire", now: 10 })!;
    expect(nextRun(expired, approved)).toBeNull();
    expect(nextRun(expired, { type: "settled" })?.status).toBe("discarded");
    expect(nextRun(nextRun(nextRun(waiting, approved)!, apply)!, applied)?.status).toBe("applied");
  }
});

test("an interrupted apply requires verified termination before a single fresh retry", () => {
  const interrupted = [plan, planned, approved, apply, cancel, force, stopped].reduce(
    (state, event) => nextRun(state, event)!,
    initialRun(manual),
  );
  expect(interrupted.status).toBe("force_canceled");
  expect(nextRun(interrupted, retried)).toBeNull();
  expect(nextRun(interrupted, { ...verified, receiptId: "old" })).toBeNull();
  const safe = nextRun(interrupted, verified)!;
  expect(nextRun(safe, { ...retried, receiptId: "old" })).toBeNull();
  const handled = nextRun(safe, retried)!;
  expect(handled.status).toBe("force_canceled");
  expect(handled.recovery?.retryId).toBe("fresh");
  expect(nextRun(handled, { ...retried, retryId: "other" })).toBeNull();
});

test("reordered and duplicate callbacks cannot resurrect a run, bypass approval or defeat a stop", async () => {
  const events = fc.constantFrom<RunEvent>(
    plan,
    planned,
    { ...planned, hasChanges: false },
    approved,
    { ...approved, comment: "" },
    { ...approved, now: 12 },
    apply,
    applied,
    cancel,
    force,
    { ...force, now: 30099 },
    { type: "stop", reason: "errored", now: 0 },
    { type: "stop", reason: "discarded", now: 0 },
    { type: "expire", now: 10 },
    stopped,
    { type: "settled" },
    verified,
    retried,
  );
  // Seed every point along a valid path, so long fault histories exercise
  // late cancellation and recovery as well as rejected starts.
  await fc.assert(
    fc.property(
      fc.constantFrom(
        manual,
        { ...manual, autoApply: true },
        { ...manual, planOnly: true },
        { ...manual, savePlan: true },
      ),
      fc.integer({ min: 0, max: 7 }),
      fc.array(events, { minLength: 1, maxLength: 50 }),
      (policy, prefix, faults) => {
        const path = [plan, planned, approved, apply, cancel, stopped, verified];
        let state = initialRun(policy);
        let approvedAtGate = false,
          interrupted = false,
          applies = 0;
        for (const event of [...path.slice(0, prefix), ...faults]) {
          const next = nextRun(Object.freeze(state), event);
          if (!next) continue;
          if (
            [
              "planned_and_finished",
              "applied",
              "canceled",
              "force_canceled",
              "errored",
              "discarded",
            ].includes(state.status)
          )
            expect(next.status).toBe(state.status);
          if (event.type === "stop" && event.reason === "force_canceled") {
            expect(state.stop).toBe("canceled");
            expect(["planning", "applying"]).toContain(state.status);
            expect(event.now).toBeGreaterThanOrEqual(30100);
          }
          if (event.type === "approve") {
            expect(event.now).toBeLessThan(10);
            expect(event.comment?.trim()).toBeTruthy();
            approvedAtGate = true;
          }
          if (event.type === "stop" || event.type === "expire") interrupted = true;
          if (interrupted) {
            expect(next.stop).toBeDefined();
            expect(["applied", "planned_and_finished"]).not.toContain(next.status);
            expect(["begin", "approve", "plan-completed"]).not.toContain(event.type);
          }
          if (event.type === "begin" && event.phase === "apply") {
            expect(policy.planOnly).toBe(false);
            expect(approvedAtGate || policy.autoApply).toBe(true);
            expect(++applies).toBe(1);
          }
          if (next.status === "applied") expect(applies).toBe(1);
          state = next;
        }
      },
    ),
    { numRuns: 500 },
  );
});

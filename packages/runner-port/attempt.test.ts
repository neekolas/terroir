import { expect, it } from "vitest";
import * as fc from "fast-check";
import { advanceAttempt, startupDeadline, type AttemptEvent } from "./src/index.ts";

const inputs = {
  startup: 0,
  configKey: "config",
  relayHash: "digest",
  gatewayRevision: "revision",
};

// Owner: runner. A final lookup can finish between inspections. Only a
// dispatch strictly before both deadlines can authorize the execute POST.
it.each([
  [120, 180_000],
  [1, 60_000],
])("closes a late startup even without an inspection (%i minute phase)", (minutes, limit) => {
  const boundAt = 42_000;
  const claim = advanceAttempt(undefined, "a", {
    type: "claim",
    startupDeadline: startupDeadline(boundAt, boundAt + minutes * 60_000),
  })!;
  const send = (elapsed: number) =>
    advanceAttempt(claim, "a", {
      type: "dispatch",
      inputs: { ...inputs, dispatchedAt: boundAt + elapsed },
    })!;
  const sent = send(limit - 1);
  expect(sent.status).toBe("dispatched");
  expect(advanceAttempt(sent, "a", { type: "startup-failed" })).toBeNull();
  expect(send(limit)).toMatchObject({
    status: "finished",
    result: { started: false, exitCode: 1 },
  });
});

// Owner: runner. A lost stop response can cause a graceful retry after a
// force stop. It must neither reopen recovery nor allow a delayed dispatch.
it("never extends recovery or reopens a receipt on cancellation retries", async () => {
  const retries = fc.array(fc.record({ force: fc.boolean(), delay: fc.nat(300_000) }), {
    minLength: 2,
    maxLength: 12,
  });
  await fc.assert(
    fc.property(retries, fc.nat(600_000), (events, expires) => {
      const dispatch: AttemptEvent = {
        type: "dispatch",
        inputs: {
          ...inputs,
          dispatchedAt: 0,
          recovery: { runId: "run", workspaceId: "ws", proof: "proof", expires },
        },
      };
      const start = { type: "claim", startupDeadline: 1 } as const;
      const claim = advanceAttempt(undefined, "a", start)!;
      let current = advanceAttempt(claim, "a", dispatch)!;
      expect(current.status).toBe("dispatched");
      let now = 0;
      let forced = false;
      for (const { force, delay } of events) {
        const event = { type: "stop", force, now } as const;
        expect(advanceAttempt(current, "b", event)).toBeNull();
        current = advanceAttempt(current, "a", event)!;
        if (current.status !== "stopping") throw new Error("Missing stop fence");
        forced ||= force;
        expect(current.force).toBe(forced);
        expect(current.recovery?.expires).toBe(forced ? undefined : Math.min(expires, 300_000));
        expect(advanceAttempt(current, "a", dispatch)).toBeNull();
        now += delay;
      }
      const stopped = advanceAttempt(current, "a", { type: "stopped" })!;
      expect(advanceAttempt(stopped, "a", start)).toBeNull();
      expect(advanceAttempt(stopped, "a", dispatch)).toBeNull();
    }),
    { seed: 182727 },
  );
});

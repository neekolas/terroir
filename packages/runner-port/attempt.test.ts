import { expect, it } from "vitest";
import * as fc from "fast-check";
import { advanceAttempt, type AttemptEvent } from "./src/index.ts";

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
          startup: 0,
          configKey: "config",
          relayHash: "digest",
          gatewayRevision: "revision",
          recovery: { runId: "run", workspaceId: "ws", proof: "proof", expires },
        },
      };
      const claim = advanceAttempt(undefined, "a", { type: "claim" })!;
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
      expect(advanceAttempt(stopped, "a", { type: "claim" })).toBeNull();
      expect(advanceAttempt(stopped, "a", dispatch)).toBeNull();
    }),
    { seed: 182727 },
  );
});

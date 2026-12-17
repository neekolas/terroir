import * as fc from "fast-check";
import { expect, test } from "vitest";
import {
  initialSync,
  readTransition,
  syncFrame,
  transition,
  type ReadState,
  type SyncEvent,
  type SyncState,
} from "./sync";

const options = { seed: 8271, numRuns: 200 };
const sequence = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER - 180 });

test("only a current snapshot can go live, and a missed change forces a new one", async () => {
  await fc.assert(
    fc.property(
      sequence,
      fc.array(fc.constantFrom("next", "duplicate", "gap", "ready", "old", "reconnect"), {
        minLength: 1,
        maxLength: 90,
      }),
      (seq, events) => {
        let state = transition(initialSync, { type: "resync", seq });
        let generation = 1;
        let ready = false;
        for (const step of events) {
          switch (step) {
            case "next":
              state = transition(state, { type: "change", seq: ++seq });
              break;
            case "duplicate":
              expect(transition(state, { type: "change", seq })).toBe(state);
              expect(transition(state, { type: "change", seq: Math.max(0, seq - 1) })).toBe(state);
              break;
            case "gap":
              seq += 2;
              state = transition(state, { type: "change", seq });
              generation++;
              ready = false;
              break;
            case "old":
              expect(transition(state, { type: "ready", generation: generation - 1 })).toBe(state);
              break;
            case "ready":
              state = transition(state, { type: "ready", generation });
              ready = true;
              break;
            case "reconnect":
              state = transition(state, { type: "disconnect" });
              expect(state.phase).toBe("reconnecting");
              expect(transition(state, { type: "ready", generation })).toBe(state);
              expect(transition(state, { type: "change", seq: seq + 1 })).toBe(state);
              state = transition(state, { type: "resync", seq });
              generation++;
              ready = false;
              break;
          }
          expect(state).toEqual({ phase: ready ? "live" : "snapshot", generation, seq });
        }
      },
    ),
    options,
  );
});

test("denial drops the watermark and absorbs late frames, completions and reconnects", async () => {
  const event: fc.Arbitrary<SyncEvent> = fc.oneof(
    fc.constant({ type: "disconnect" } as const),
    fc.record({ type: fc.constantFrom("resync" as const, "change" as const), seq: sequence }),
    fc.record({ type: fc.constant("ready" as const), generation: fc.nat(10) }),
  );
  await fc.assert(
    fc.property(fc.array(event), fc.array(event), (prefix, suffix) => {
      const before = prefix.reduce<SyncState>(transition, initialSync);
      const denied = transition(before, { type: "denied" });
      expect(denied).toEqual({ phase: "denied", generation: before.generation + 1 });
      expect(suffix.reduce<SyncState>(transition, denied)).toBe(denied);
    }),
    options,
  );
});

test("refresh bursts coalesce, publish within two reads and never defer access checks", async () => {
  const batch = fc.tuple(fc.nat(4), fc.constantFrom("success" as const, "required" as const));
  await fc.assert(
    fc.property(fc.array(batch), (batches) => {
      let state: ReadState = "idle";
      let skipped = 0;
      for (const [refreshes, outcome] of batches) {
        if (state === "idle") {
          const start = readTransition(state, "refresh");
          expect(start.start).toBe(true);
          state = start.state;
        }
        for (let i = 0; i < refreshes; i++) {
          const next = readTransition(state, "refresh");
          expect(next.start || next.publish).toBeUndefined();
          state = next.state;
        }
        const done = readTransition(state, outcome);
        expect(!!done.start).toBe(refreshes > 0);
        if (!refreshes || outcome === "required") expect(done.publish).toBe(true);
        else if (!skipped) expect(done.publish).toBeUndefined();
        skipped = done.publish ? 0 : skipped + 1;
        expect(skipped).toBeLessThan(2);
        state = done.state;
      }
      const disposed = readTransition(state, "dispose");
      expect(disposed).toEqual({ state: "disposed" });
      for (const event of ["refresh", "success", "required"] as const)
        expect(readTransition(disposed.state, event)).toEqual(disposed);
    }),
    options,
  );
});

test("only sequenced server notifications enter the state machine", () => {
  expect(syncFrame("not JSON")).toBeUndefined();
  expect(syncFrame('{"type":"change","seq":-1}')).toBeUndefined();
  expect(syncFrame('{"type":"denied","seq":1}')).toBeUndefined();
  expect(syncFrame('{"type":"resync","seq":0}')).toEqual({ type: "resync", seq: 0 });
});

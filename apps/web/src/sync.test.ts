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

test("coalesced reads finish only after the last invalidation and never after disposal", async () => {
  await fc.assert(
    fc.property(fc.array(fc.boolean()), (steps) => {
      let state: ReadState = readTransition("idle", "refresh");
      let requested = 1;
      let inFlight = requested;
      for (const refresh of steps) {
        if (refresh) {
          requested++;
          state = readTransition(state, "refresh");
        } else {
          state = readTransition(state, "resolve");
          if (state === "idle") {
            expect(inFlight).toBe(requested);
            state = readTransition(state, "refresh");
            requested++;
          } else expect(inFlight).toBeLessThan(requested);
          inFlight = requested;
        }
      }
      const disposed = readTransition(state, "dispose");
      expect(readTransition(disposed, "resolve")).toBe("disposed");
      expect(readTransition(disposed, "refresh")).toBe("disposed");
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

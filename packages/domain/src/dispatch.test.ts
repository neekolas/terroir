import * as fc from "fast-check";
import { expect, test } from "vitest";
import { dispatchDeadline, nextDispatch } from "./dispatch";

// Owner: execution. A deployment can interrupt preparation repeatedly.
// Only the preparation clock restarts, never the original two-hour grant.
test("deferrals cannot extend a grant or let a late preparation start Terraform", async () => {
  const minute = 60_000;
  const elapsed = fc.integer({ min: 0, max: 20 * minute });
  await fc.assert(
    fc.property(
      fc.array(elapsed, { maxLength: 16 }),
      fc.integer({ min: 1, max: 3 * minute - 1 }),
      fc.integer({ min: 1, max: 120 }),
      (waits, preparation, limit) => {
        const start = 1_000;
        const expires = start + 120 * minute;
        const grant = nextDispatch({ stage: "queued" }, "grant", start, limit)!;
        let now = start;
        let claim = nextDispatch(grant, "prepare", now, limit)!;
        for (const wait of waits) {
          const paused = nextDispatch(claim, "defer", now, limit)!;
          now += wait;
          expect(nextDispatch(paused, "prepare", now, limit)).toBeNull();
          const resumed = nextDispatch(paused, "resume", now, limit);
          if (now >= expires) {
            expect(resumed).toBeNull();
            return;
          }
          claim = resumed!;
        }
        const cutoff = Math.min(now + 3 * minute, expires);
        expect(nextDispatch(claim, "bind", cutoff, limit)).toBeNull();
        const bindAt = Math.min(now + preparation, cutoff - 1);
        const bound = nextDispatch(claim, "bind", bindAt, limit)!;
        const executionEnds = bindAt + limit * minute;
        const sendBy = Math.min(cutoff, executionEnds);
        expect(nextDispatch(bound, "send", sendBy, limit)).toBeNull();
        const sent = nextDispatch(bound, "send", sendBy - 1, limit);
        expect(sent && dispatchDeadline(sent, limit)).toBe(executionEnds);
      },
    ),
    { seed: 417, numRuns: 150 },
  );
});

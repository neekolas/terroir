import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as fc from "fast-check";
import { test, vi } from "vitest";
import { Admission, type Phase } from "../../apps/control-plane/src/state/admission";
import { id, type Env } from "../../apps/control-plane/src/platform";

const schema = readFileSync(
  new URL("../../apps/control-plane/migrations/0011_maintenance.sql", import.meta.url),
  "utf8",
);

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
}));

// Only the host bindings are adapted. Admission installs its own SQL tables
// and triggers, and the gate lookup uses the production migration above.
function workspace(db: DatabaseSync) {
  db.exec(schema);
  const kv = new Map<string, unknown>();
  const storage = {
    kv: Object.assign(kv, {
      put: kv.set,
      list: ({ prefix }: { prefix: string }) => [...kv].filter(([key]) => key.startsWith(prefix)),
    }),
    sql: {
      exec(text: string, ...params: SQLInputValue[]) {
        if (text.trimStart().startsWith("CREATE")) return db.exec(text);
        const rows = db.prepare(text).all(...params);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn: () => unknown) {
      db.exec("BEGIN");
      const result = fn();
      db.exec("COMMIT");
      return result;
    },
  };
  const ctx = { storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() };
  const session = { prepare: (text: string) => ({ first: () => db.prepare(text).get() }) };
  const env = { DB: { withSession: () => session } };
  return new Admission(ctx as unknown as DurableObjectState, env as unknown as Env);
}

// Poll a FIFO independently of the SQLite positions and persisted statuses.
// Cancellation can target any live position or arrive before admission.
const operation = fc.oneof(
  fc.constant("enqueue"),
  fc.constantFrom("complete", "force-stop", "plan-timeout", "cancel-early", "drain"),
  fc.record({ cancel: fc.nat({ max: 10 }) }),
);

function job() {
  const receipt = () => id("receipt") + "-" + Date.now();
  return { run: id("run"), plan: receipt(), apply: receipt() };
}

type Job = ReturnType<typeof job>;

test("only the FIFO head can mutate, and canceled or superseded receipts stay closed", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 10 }), async (commands) => {
      const db = new DatabaseSync(":memory:");
      const q = workspace(db);
      const fifo: Job[] = [];
      const terminal: Job[] = [];
      let generation = 0;
      const dispatch = (item: Job, phase: Phase, fence = generation) =>
        q.dispatch(item.run, phase, item[phase], null, phase + "-token", fence);
      const checkClosed = async (item: Job) => {
        for (const phase of ["plan", "apply"] as const)
          assert.equal(await q.admit(item.run, phase, item[phase]), "closed");
      };
      const checkQueue = async (blocked = false) => {
        // A waiter can poll before the rightful owner after a release.
        for (const item of [...fifo].reverse()) {
          const first = !blocked && fifo[0] === item;
          assert.equal(await q.admit(item.run, "plan", item.plan), first ? "granted" : "waiting");
          if (!first) assert.equal(await dispatch(item, "plan"), false);
        }
      };
      try {
        for (const command of commands) {
          if (!fifo.length) fifo.push(job());
          await checkQueue();
          if (command === "enqueue") {
            fifo.push(job());
            continue;
          }
          if (command === "drain") {
            db.exec("UPDATE deployment_gate SET enabled=1");
            assert.equal(await dispatch(fifo[0], "plan"), false);
            await checkQueue(true);
            db.exec("UPDATE deployment_gate SET enabled=0");
            continue;
          }
          const index = typeof command === "object" ? command.cancel % fifo.length : 0;
          const item = command === "cancel-early" ? job() : fifo.splice(index, 1)[0];
          const { run, plan, apply } = item;
          terminal.push(item);
          if (command === "plan-timeout") {
            assert.equal(await dispatch(item, "plan"), true);
            db.exec("UPDATE admission SET expires=0 WHERE state='dispatched'");
            assert.equal(q.executor(run, "plan-token"), null);
            assert.equal(q.busy(), true);
            q.close(run, "plan", plan);
            assert.equal(q.busy(), true);
            q.close(run, "apply", apply);
            q.release(run, "plan", plan, false);
          } else if (command === "complete" || command === "force-stop") {
            if (generation > 0) assert.equal(await dispatch(item, "plan", generation - 1), false);
            assert.equal(await dispatch(item, "plan"), true);
            assert.equal(q.transfer(run, plan, apply), true);
            assert.equal(q.transfer(run, plan, apply), true); // Lost reply
            assert.equal(q.transfer(run, apply, apply), false);
            assert.equal(q.executor(run, "plan-token"), null);
            await checkQueue(true);
            assert.equal(await dispatch(item, "apply"), true);
            assert.equal(q.executor(run, "apply-token")?.receiptId, apply);
            if (command === "force-stop") {
              q.close(run, "apply", apply);
              assert.equal(q.executor(run, "apply-token"), null);
              assert.equal(q.canStage(run, apply), true);
              await checkQueue(true);
              q.release(run, "apply", apply, true);
              generation++;
              assert.equal(q.generation(), generation);
              await checkQueue(true);
              assert.equal(q.reconcile(apply, null), false);
              // A later alarm can prove termination after a lost release reply.
              // Replaying an earlier unverified outcome cannot erase that proof.
              assert.equal(q.release(run, "apply", apply, true, true)?.stopped, true);
              assert.equal(q.release(run, "apply", apply, true, false)?.stopped, true);
              assert.equal(q.generation(), generation);
              assert.equal(q.reconcile(apply, "stale"), false);
              assert.equal(q.reconcile(apply, null), true);
              generation++;
              assert.equal(q.generation(), generation);
            } else q.release(run, "apply", apply, false);
          } else {
            q.close(run, "plan", plan);
            q.close(run, "apply", apply);
            assert.equal(await dispatch(item, "plan"), false);
          }
          await checkClosed(item);
        }
        await checkQueue();
        // Even a delayed writer bypassing admit() cannot revive a closed slot.
        if (terminal.length)
          assert.throws(
            () => db.exec("UPDATE admission SET state='granted' WHERE state='closed'"),
            { errcode: 1811 }, // SQLITE_CONSTRAINT_TRIGGER
          );
        // After tombstone collection the original receipt must still be unusable.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.advanceTimersByTime(70 * 86_400_000);
        for (const item of terminal) await checkClosed(item);
      } finally {
        vi.useRealTimers();
        db.close();
      }
    }),
    { seed: 517, numRuns: 40 },
  );
});

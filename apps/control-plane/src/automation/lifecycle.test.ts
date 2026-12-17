import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { expect, test } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import {
  scheduleStep,
  claimSlot,
  manualCheck,
  editSchedule,
  scheduleOutcome,
  scheduleAuthorization,
  completeSlot,
  deliveryStep,
  triggerAuthorization,
  claimDelivery,
  acknowledgeDelivery,
  delayDelivery,
  retryDelivery,
  type ScheduleClock,
  type Delivery,
} from "./lifecycle";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
    SELECT 'ws','source',id,'{"assessmentsEnabled":true,"globalRemoteState":false,"projectRemoteState":false}' FROM projects;
    UPDATE schedules SET checked=0;`);
  return db;
}

test("overlapping clocks claim every due UTC minute once, including ties and replayed completions", async () => {
  const rate = fc.constantFrom(1, 2, 3, 4, 5, 6, 10);
  await fc.assert(
    fc.property(rate, rate, fc.integer({ min: 1, max: 24 }), (a, b, minutes) => {
      const db = setup();
      try {
        db.prepare("UPDATE schedules SET cron=?,scheduled_cron=?").run(
          "*/" + a + " * * * *",
          "*/" + b + " * * * *",
        );
        const read = db.prepare("SELECT 1 enabled,* FROM schedules");
        const expected: string[] = [];
        // Enumerate each minute directly, independently of Cron and the cursor algorithm.
        for (let minute = 1; minute <= minutes; minute++) {
          if (minute % b === 0) expected.push("scheduled:" + minute * 60);
          if (minute % a === 0) expected.push("drift:" + minute * 60);
        }
        const claim = db.prepare(claimSlot);
        const complete = db.prepare(completeSlot);
        const state = () => read.get() as unknown as ScheduleClock;
        const step = () => scheduleStep(state(), minutes * 60);
        let previous = "";
        for (const slot of expected) {
          const s = state();
          const due = step();
          if (due.kind !== "claim") throw Error("Missed slot " + slot);
          expect(due.slot).toBe(slot);
          const args = [...due.values, "ws", 1, s.checked, s.run_checked ?? s.checked];
          expect(claim.run(...args).changes).toBe(1);
          expect(step().kind).toBe("dispatch");
          db.exec("UPDATE schedules SET pending_run='run'");
          expect(step()).toEqual({ kind: "observe", runId: "run" });
          expect(complete.run("healthy", "past", "run", "ws", previous).changes).toBe(0);
          expect(complete.run("healthy", "now", "run", "ws", slot).changes).toBe(1);
          // A second tick read the same inputs before the first one committed.
          expect(claim.run(...args).changes).toBe(0);
          previous = slot;
        }
        expect(step().kind).toBe("idle");
      } finally {
        db.close();
      }
    }),
  );
});

test("only automatic failures under the current schedule count toward pause, preserving drift evidence", () => {
  const db = setup();
  try {
    const claim = db.prepare(claimSlot);
    const manual = db.prepare(manualCheck);
    const finish = db.prepare(completeSlot);
    const read = db.prepare("SELECT * FROM schedules");
    const attach = db.prepare("UPDATE schedules SET pending_run=?");
    expect(manual.run("manual-first", "ws").changes).toBe(1);
    attach.run("evidence");
    finish.run("drifted", "first", "evidence", "ws", "manual-first");
    // A new cron gets five attempts even when the old one was about to pause.
    db.function("unixepoch", () => 0);
    db.exec("UPDATE schedules SET failures=4,scheduled_cron='0 7 * * *'");
    const save = db.prepare(editSchedule);
    const edit = (revision: number) => save.run("0 6 * * *", "0 7 * * *", 0, 0, "ws", revision);
    expect(edit(1).changes).toBe(1);
    const stops = ["canceled", "force_canceled", "discarded", "discarded", "canceled"] as const;
    for (const [prev, stop] of stops.entries()) {
      const i = prev + 1;
      // A manual check can fail before the scheduler even has a run ID.
      expect(manual.run("manual-" + i, "ws").changes).toBe(1);
      finish.run("errored", "now", null, "ws", "manual-" + i);
      const prior = read.get()!;
      const slot = "scheduled:" + i;
      expect(claim.run(prev, i, slot, "scheduled", "ws", 2, prev, prev).changes).toBe(1);
      attach.run("stopped");
      finish.run(scheduleOutcome(stop, true), "now", "stopped", "ws", slot);
      expect(read.get()).toMatchObject({ ...prior, run_checked: i });
      expect(claim.run(i, i, "drift:" + i, "drift", "ws", 2, prev, i).changes).toBe(1);
      attach.run("run" + i);
      // Reasserting the same settings cannot erase failures or supersede a live check.
      if (i === 5) expect(edit(2).changes).toBe(1);
      finish.run(scheduleOutcome("errored", false), "now", "run" + i, "ws", "drift:" + i);
      expect(read.get()).toMatchObject({
        status: "drifted",
        drifted_at: "first",
        run_id: "evidence",
        last_attempt_run_id: "run" + i,
        paused: Number(i === 5),
        revision: i === 5 ? 3 : 2,
        failures: i,
      });
    }
    manual.run("manual-final", "ws");
    attach.run("last");
    const clean = scheduleOutcome("planned_and_finished", false);
    finish.run(clean, "now", "last", "ws", "manual-final");
    expect(read.get()).toMatchObject({
      status: "healthy",
      drifted_at: null,
      run_id: "last",
      failures: 5,
      paused: 1,
    });
  } finally {
    db.close();
  }
});

test("a schedule edit leaves a parked run alone and excludes its stale result", () => {
  const db = setup();
  try {
    const save = db.prepare(editSchedule);
    const pause = (revision: number) =>
      save.run("0 3 * * *", "0 6 * * *", 1, 1, "ws", revision).changes;
    const grant = db.prepare(scheduleAuthorization);
    const read = db.prepare("SELECT 1 enabled,* FROM schedules");
    db.exec("UPDATE schedules SET status='drifted',run_id='evidence',failures=2");
    const claim = db.prepare(claimSlot);
    claim.run(0, 60, "scheduled:60", "scheduled", "ws", 1, 0, 0);
    db.exec("UPDATE schedules SET pending_run='awaiting'");
    expect(pause(1)).toBe(1);
    expect(pause(1)).toBe(0);
    expect(scheduleStep(read.get() as unknown as ScheduleClock, 120)).toEqual({
      kind: "observe",
      runId: "awaiting",
    });
    expect(db.prepare(manualCheck).run("manual", "ws").changes).toBe(0);
    const finish = db.prepare(completeSlot);
    expect(finish.run("healthy", "now", "wrong", "ws", "scheduled:60").changes).toBe(0);
    expect(
      finish.run(scheduleOutcome("applied", true), "now", "awaiting", "ws", "scheduled:60").changes,
    ).toBe(1);
    expect(read.get()).toMatchObject({
      revision: 2,
      paused: 1,
      pending_slot: null,
      run_id: "evidence",
      status: "drifted",
      failures: 2,
    });
    db.exec("UPDATE schedules SET checked=0,run_checked=0,paused=0");
    claim.run(0, 120, "scheduled:120", "scheduled", "ws", 2, 0, 0);
    db.exec("UPDATE schedules SET pending_run='automatic'");
    expect(pause(2)).toBe(0);
    expect(grant.get("ws", "automatic")).toMatchObject({ pending_slot: "scheduled:120" });
    expect(grant.get("ws", "wrong")).toBeUndefined();
    db.exec("UPDATE workspaces SET settings=json_set(settings,'$.assessmentsEnabled',0)");
    expect(read.get()).toMatchObject({ failures: 0 });
    expect(grant.get("ws", "automatic")).toBeUndefined();
  } finally {
    db.close();
  }
});

test("lost acknowledgements keep one run identity and stale leases cannot deliver or apply again", async () => {
  await fc.assert(
    fc.property(
      fc.boolean(),
      fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
      (changed, crashes) => {
        const db = setup();
        try {
          db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
        SELECT 'dst','destination',project_id,settings FROM workspaces;
        INSERT INTO run_triggers VALUES('edge','ws','dst','now');
        INSERT INTO trigger_queue(edge,upstream,destination_revision) VALUES('edge','original',1);`);
          const read =
            db.prepare(`SELECT q.*,e.destination,d.revision,1 auto_apply FROM trigger_queue q
        JOIN run_triggers e ON q.edge=e.id JOIN workspaces d ON e.destination=d.id`);
          const claim = db.prepare(claimDelivery);
          const ack = db.prepare(acknowledgeDelivery);
          const delay = db.prepare(delayDelivery);
          const remove = db.prepare("UPDATE workspaces SET delete_token='token' WHERE id='ws'");
          const lease = (n: number) => deliveryStep(read.get() as unknown as Delivery, "token" + n);
          const stale = lease(-1);
          if (changed) db.exec("UPDATE workspaces SET revision=2 WHERE id='dst'");
          const first = lease(0);
          expect(first.autoApply).toBe(!changed);
          expect(claim.run(...first.values).changes).toBe(1);
          let previous = first;
          // Include five consecutive failures after any mix of lost responses and delayed retries.
          const sequence = [...crashes, true, ...Array<boolean>(5).fill(false)];
          let failed = 0;
          for (const [i, crash] of sequence.entries()) {
            expect(remove.run().changes).toBe(0);
            if (crash) db.exec("UPDATE trigger_queue SET claimed_until=0");
            else {
              expect(delay.run("Recovery pending", ...previous.owner).changes).toBe(1);
              expect(delay.run("Duplicate failure", ...previous.owner).changes).toBe(0);
              expect(ack.run(...previous.owner).changes).toBe(0);
              failed++;
              expect(claim.run(...lease(i + 1).values).changes).toBe(0);
              db.exec("UPDATE trigger_queue SET retry=0");
            }
            const retry = lease(i + 1);
            expect(read.get()!.attempts).toBe(failed);
            if (failed === 5) {
              failed = 0;
              expect(claim.run(...retry.values).changes).toBe(0);
              const reset = db.prepare(retryDelivery);
              const args = ["edge", previous.owner[2], "ws", "dst"];
              expect(reset.run(...args).changes).toBe(1);
              expect(reset.run(...args).changes).toBe(0);
            }
            const next = lease(i + 1);
            expect(claim.run(...stale.values).changes).toBe(0);
            expect(claim.run(...next.values).changes).toBe(1);
            expect(next.key).toBe(first.key);
            expect(next.autoApply).toBe(false);
            expect(ack.run(...previous.owner).changes).toBe(0);
            previous = next;
          }
          db.exec("UPDATE trigger_queue SET claimed_until=0");
          expect(remove.run().changes).toBe(1);
          expect(claim.run(...lease(99).values).changes).toBe(0);
          db.exec("DELETE FROM workspaces WHERE id='ws'");
          expect(read.get()).toBeUndefined();
        } finally {
          db.close();
        }
      },
    ),
  );
});

test("a delivered trigger loses automatic approval on a project move, even after moving back", () => {
  const db = setup();
  try {
    db.exec(`INSERT INTO projects(id,name) VALUES('other','Other');
      INSERT INTO workspaces(id,name,project_id,settings)
        SELECT 'dst','destination',project_id,json_set(settings,'$.autoApplyRunTrigger',1) FROM workspaces;
      INSERT INTO run_triggers VALUES('edge','ws','dst','now');
      INSERT INTO trigger_queue(edge,upstream,destination_revision) VALUES('edge','upstream',1);`);
    const job = db
      .prepare(`SELECT q.*,e.destination,d.revision,json_extract(d.settings,'$.autoApplyRunTrigger') auto_apply
      FROM trigger_queue q JOIN run_triggers e ON q.edge=e.id JOIN workspaces d ON e.destination=d.id`)
      .get() as unknown as Delivery;
    const step = deliveryStep(job, "claim");
    expect(step.autoApply).toBe(true);
    expect(db.prepare(claimDelivery).run(...step.values).changes).toBe(1);
    expect(db.prepare(acknowledgeDelivery).run(...step.owner).changes).toBe(1);
    const check = db.prepare(triggerAuthorization);
    const approved = () => !!check.get(job.destination, step.destinationRevision!);
    expect(approved()).toBe(true);
    const move = db.prepare(
      "UPDATE workspaces SET project_id=?,revision=revision+1 WHERE id='dst'",
    );
    move.run("other");
    expect(approved()).toBe(false);
    move.run(db.prepare("SELECT project_id FROM workspaces WHERE id='ws'").get()!.project_id);
    expect(approved()).toBe(false);
  } finally {
    db.close();
  }
});

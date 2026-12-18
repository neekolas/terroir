import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorResponse } from "@terroir-infra/tfe-protocol";
import * as fc from "fast-check";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import { onRunComplete, registerAutomation, tick } from "../automation";
import { registerIdentity } from "../identity";
import { registerVariables } from "../variables";
import { credentialType } from "../ownership";
import { registerDirectory } from "../directory";
import { ApiError, type AppEnv, type Env } from "../platform";
import { systemRunId } from "../runs/model";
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

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

function setup(id = "ws") {
  const db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.prepare(`INSERT INTO workspaces(id,name,project_id,settings)
    SELECT ?,'source',id,'{"tags":[],"assessmentsEnabled":true,"globalRemoteState":false,"projectRemoteState":false}' FROM projects`).run(
    id,
  );
  db.exec("UPDATE schedules SET checked=0");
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

// Use the production handlers, permissions and SQL with an empty workspace.
function automationHost(db: DatabaseSync) {
  db.exec("INSERT INTO users(id,email,subject) VALUES('u','owner@example.test','sub')");
  db.exec("INSERT INTO api_tokens(id,hash,kind,subject) VALUES('pat','hash','user','u')");
  const session = {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bind = (...args: SQLInputValue[]) => ({
        first(column?: string) {
          const row = stmt.get(...args);
          return column ? row?.[column] : row;
        },
        all: () => ({
          results: stmt.all(...args),
          meta: db.prepare("select changes() changes").get(),
        }),
        run: () => ({ meta: stmt.run(...args) }),
      });
      return { ...bind(), bind };
    },
    batch: (queries: { all(): unknown }[]) => queries.map((q) => q.all()),
  };
  const records = new Map<string, unknown>();
  const env = {
    ORG_NAME: "acme",
    OWNER_EMAIL: "owner@example.test",
    DB: { withSession: () => session },
    WORKSPACES: {
      getByName: () => ({
        busy: () => false,
        beginDelete: () => null,
        overview: () => ({ locked: false, activity: null }),
        configurationHeads: () => ({ reserved: 0 }),
        readRecord: (key: string) => ({
          version: records.has(key) ? 1 : 0,
          value: structuredClone(records.get(key) ?? null),
        }),
        compareAndSet: (key: string, _version: number, value: unknown) => {
          records.set(key, structuredClone(value));
          return true;
        },
      }),
    },
    RUNS: { getByName: () => ({ snapshot: () => null }) },
  } as unknown as Env;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("db", env.DB.withSession("first-primary"));
    const scope = "access:" + (Math.floor(Date.now() / 1000) + 300);
    const auth = c.req.header("X-Test-Session") ? { scope } : { tokenId: "pat" };
    c.set("principal", { kind: "user", id: "u", name: "Owner", owner: true, ...auth });
    await next();
  });
  app.onError((error) => {
    if (error instanceof ApiError) return errorResponse(error.status, error.message);
    throw error;
  });
  registerAutomation(app);
  registerDirectory(app);
  registerIdentity(app);
  registerVariables(app);
  const request = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, body: JSON.stringify(body) }, env);
  const dashboard = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { "X-Test-Session": "1", "User-Agent": "go-tfe" },
        body: JSON.stringify(body),
      },
      env,
    );
  return { request, dashboard, env };
}

test("before first apply both clocks skip empty slots but Check now reports the error", async () => {
  using db = setup();
  const { request, env } = automationHost(db);
  db.exec("UPDATE schedules SET failures=4,scheduled_cron=cron,last_checked_at='prior'");
  const read = db.prepare("SELECT * FROM schedules");
  const due = 3 * 3600;
  // The first worker lost the claim reply. Recover it, then run the tied check.
  const claim = db.prepare(claimSlot);
  expect(claim.run(0, due, "scheduled:" + due, "scheduled", "ws", 1, 0, 0).changes).toBe(1);
  await tick(env, due * 1000);
  const unchanged = { run_checked: due, pending_slot: null, failures: 4, paused: 0 };
  expect(read.get()).toMatchObject({ ...unchanged, checked: 0, last_checked_at: "prior" });
  await tick(env, due * 1000);
  expect(read.get()).toMatchObject({
    ...unchanged,
    checked: due,
    status: "unknown",
    last_checked_at: "prior",
  });
  // A manual claim recovered by the clock must still record a failed attempt.
  expect(db.prepare(manualCheck).run("lost", "ws").changes).toBe(1);
  await tick(env, due * 1000);
  expect(read.get()).toMatchObject({ ...unchanged, status: "errored" });
  const response = await request("POST", "/api/internal/drift/ws/check");
  expect(response.status).toBe(422);
  expect(read.get()).toMatchObject({ ...unchanged, status: "errored" });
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
  } finally {
    db.close();
  }
});

test("workspace edits and deletion cannot revoke a scheduled automatic approval", async () => {
  const ws = "ws-test";
  using db = setup(ws);
  const { request, env } = automationHost(db);
  db.exec("UPDATE schedules SET scheduled_cron='* * * * *',auto_apply=1,failures=4");
  const slot = "scheduled:60";
  const run = await systemRunId(ws, "scheduled", slot);
  const claim = () => db.prepare(claimSlot).run(0, 60, slot, "scheduled", ws, 1, 0, 0).changes;
  // A tick read this slot before deletion reserved the workspace.
  db.exec("UPDATE workspaces SET delete_token='token',safe_delete=0");
  expect(claim()).toBe(0);
  db.exec("UPDATE workspaces SET delete_token=NULL,safe_delete=NULL");
  expect(claim()).toBe(1);
  const workspace = db.prepare("SELECT name,revision,assessments_enabled FROM workspaces");
  const policy = db.prepare("SELECT revision,failures,pending_slot FROM schedules");
  const grant = db.prepare(scheduleAuthorization);
  const remove = () => request("DELETE", "/api/v2/workspaces/" + ws);
  const toggle = () =>
    request("PATCH", "/api/v2/workspaces/" + ws, {
      data: { type: "workspaces", attributes: { name: "edited", "assessments-enabled": false } },
    });
  const before = workspace.get();
  expect((await remove()).status).toBe(409);
  expect((await toggle()).status).toBe(409);
  db.prepare("UPDATE schedules SET pending_run=?").run(run);
  expect((await remove()).status).toBe(409);
  expect((await toggle()).status).toBe(409);
  expect(workspace.get()).toEqual(before);
  expect(policy.get()).toEqual({ revision: 1, failures: 4, pending_slot: slot });
  expect(db.prepare(editSchedule).run("0 3 * * *", null, 0, 1, ws, 1).changes).toBe(0);
  expect(grant.get(ws, run)).toMatchObject({ pending_slot: slot });
  expect(grant.get(ws, "wrong")).toBeUndefined();
  await onRunComplete(env, ws, run, "canceled", false, false);
  expect(grant.get(ws, run)).toBeUndefined();
  expect((await toggle()).status).toBe(200);
  expect(workspace.get()).toMatchObject({ name: "edited", assessments_enabled: 0 });
  expect(policy.get()).toEqual({ revision: 2, failures: 0, pending_slot: null });
  expect((await remove()).status).toBe(204);
  expect(policy.get()).toBeUndefined();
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
        INSERT INTO run_triggers(id,source,destination,created) VALUES('edge','ws','dst','now');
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
      INSERT INTO run_triggers(id,source,destination,created) VALUES('edge','ws','dst','now');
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

test("only authenticated writes claim settings, independent of User-Agent and user ID", async () => {
  using db = setup("ws-test");
  const { request, dashboard } = automationHost(db);
  const path = "/api/v2/workspaces/ws-test";
  const patch = (name: string, revision?: number) => ({
    data: { type: "workspaces", attributes: { name, revision } },
  });
  const managed = () =>
    db.prepare("SELECT json_extract(settings,'$.managed') AS flag FROM workspaces").get()?.flag;
  expect((await request("GET", path)).status).toBe(200);
  expect((await dashboard("PATCH", path, patch("manual", 1))).status).toBe(200);
  expect(managed()).toBe(0);
  expect((await request("PATCH", path, patch("declared"))).status).toBe(200);
  expect(managed()).toBe(1);
  expect((await dashboard("PATCH", path, patch("stale", 2))).status).toBe(403);
  expect((await dashboard("PATCH", path, patch("override", 3))).status).toBe(403);
  expect((await dashboard("POST", path + "/actions/safe-delete", { revision: 3 })).status).toBe(
    403,
  );
  expect((await dashboard("DELETE", path, { revision: 3 })).status).toBe(403);
  expect((await request("PATCH", path, patch("redeployed"))).status).toBe(200);
});

test("bootstrap, bearer and dashboard credentials have distinct sources", () => {
  const actor = { id: "u", name: "Owner", owner: true };
  expect(credentialType({ ...actor, kind: "management", tokenId: "run", scope: "apply" })).toBe(
    "bootstrap-run",
  );
  expect(credentialType({ ...actor, kind: "user", scope: "access:42" })).toBe("cloudflare-access");
  for (const kind of ["user", "organization", "team"] as const)
    expect(credentialType({ ...actor, kind, tokenId: "pat" })).toBe("api-token");
});

test("API-owned teams and GitHub trust rules reject dashboard replacements", async () => {
  using db = setup("ws-test");
  const { request, dashboard } = automationHost(db);
  const team = await request("POST", "/api/v2/organizations/acme/teams", {
    data: { type: "teams", attributes: { name: "ops" } },
  });
  expect(team.status).toBe(201);
  const { data } = (await team.json()) as {
    data: { id: string; attributes: Record<string, unknown> };
  };
  expect(data.attributes["iac-managed"]).toBe(true);
  const path = "/api/v2/teams/" + data.id;
  expect(
    (
      await dashboard("PATCH", path, {
        data: { attributes: { name: "new", "expected-name": "ops" } },
      })
    ).status,
  ).toBe(403);
  expect((await dashboard("DELETE", path)).status).toBe(403);
  const members = path + "/relationships/users";
  const assignment = { data: [{ type: "users", id: "u" }] };
  expect((await dashboard("POST", members, assignment)).status).toBe(204);
  expect((await request("PATCH", members, assignment)).status).toBe(204);
  expect((await dashboard("DELETE", members, assignment)).status).toBe(403);
  const rule = {
    name: "deploy",
    workspace_id: "ws-test",
    repository_id: "1",
    repository_owner_id: "2",
    repository_pattern: "org/repo",
    workflow_ref_pattern: "org/repo/.github/workflows/deploy.yml@refs/heads/main",
    ref_pattern: "refs/heads/main",
    events: ["push"],
    max_permission: "plan",
  };
  const suffix = "/github-oidc-trust-rules/deploy";
  const put = await request("PUT", "/api/v1/admin" + suffix, rule);
  expect(put.status).toBe(200);
  const { revision } = (await put.json()) as { revision: string };
  expect(
    (await dashboard("PUT", "/api/internal" + suffix, { ...rule, revision, managed: false }))
      .status,
  ).toBe(403);
  expect((await dashboard("DELETE", "/api/internal" + suffix, { revision })).status).toBe(403);
  expect((await request("GET", "/api/v1/admin" + suffix)).status).toBe(200);
});

test("workspace variables and schedules have independent ownership", async () => {
  using db = setup("ws-test");
  const { request, dashboard } = automationHost(db);
  const path = "/api/v2/workspaces/ws-test/vars";
  const variable = (key: string) => ({
    data: { type: "vars", attributes: { key, value: "value", category: "env" } },
  });
  const created = await request("POST", path, variable("DECLARED"));
  expect(created.status).toBe(201);
  const { data } = (await created.json()) as { data: { id: string } };
  expect((await dashboard("DELETE", path + "/" + data.id)).status).toBe(403);
  const manual = await dashboard("POST", path, variable("MANUAL"));
  expect(manual.status).toBe(201);
  expect(
    (
      await dashboard(
        "DELETE",
        path + "/" + ((await manual.json()) as { data: { id: string } }).data.id,
      )
    ).status,
  ).toBe(204);
  const schedule = "/api/v1/admin/schedules/ws-test";
  expect((await request("PUT", schedule, { cron: "0 4 * * *" })).status).toBe(200);
  expect((await dashboard("PATCH", "/api/internal/drift/ws-test", { paused: true })).status).toBe(
    403,
  );
  expect((await request("DELETE", schedule)).status).toBe(204);
  expect(db.prepare("SELECT managed FROM schedules").get()?.managed).toBe(0);
});

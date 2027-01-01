import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as fc from "fast-check";
import { test, vi } from "vitest";
import type { PhaseResult, PhaseSpec, SavedPlan } from "../../packages/runner-port/src/index";
import { planArtifacts } from "../../apps/control-plane/src/runner";
import { RunDO } from "../../apps/control-plane/src/runs/actor";
import {
  defaultConfiguration,
  prepareRun,
  startRun,
} from "../../apps/control-plane/src/runs/admission";
import {
  acceptConfiguration,
  writeConfiguration,
} from "../../apps/control-plane/src/runs/configuration-store";
import {
  authorizeExecutor,
  livePhase,
  sha256,
  systemRunId,
  type RunRecord,
} from "../../apps/control-plane/src/runs/model";
import { indexReference, references } from "../../apps/control-plane/src/runs/references";
import type { Phase } from "../../apps/control-plane/src/state/admission";
import { WorkspaceDO } from "../../apps/control-plane/src/state/actor";
import type { WritingTicket } from "../../apps/control-plane/src/state/snapshot";
import { withUpload } from "../../apps/control-plane/src/state/stream";
import { id, type Env, type Principal } from "../../apps/control-plane/src/platform";
import { directorySchema } from "../d1";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

function host(db: DatabaseSync) {
  let values = new Map<string, unknown>();
  let barrier: Promise<unknown> = Promise.resolve();
  const work: Promise<unknown>[] = [];
  const storage = {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => values.set(key, structuredClone(value)),
      delete: (key: string) => values.delete(key),
      list: ({ prefix }: { prefix: string }) =>
        [...values].filter(([key]) => key.startsWith(prefix)),
    },
    sql: {
      exec(text: string, ...params: SQLInputValue[]) {
        if (text.trimStart().startsWith("CREATE")) return db.exec(text);
        const rows = db.prepare(text).all(...params);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn: () => unknown) {
      const saved = new Map(values);
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        values = saved;
        throw error;
      }
    },
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
  const ctx = {
    storage,
    getWebSockets: () => [],
    waitUntil: (pending: Promise<unknown>) => work.push(pending),
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      barrier = barrier.then(fn, fn);
      return barrier;
    },
  };
  return { ctx: ctx as unknown as DurableObjectState, work };
}

function workspaceHost(db: DatabaseSync) {
  db.exec(directorySchema);
  const session = {
    prepare: (text: string) => ({
      first: () => db.prepare(text).get(),
      bind: (...params: SQLInputValue[]) => ({
        first(column?: string) {
          const row = db.prepare(text).get(...params);
          return column ? row?.[column] : row;
        },
        run: () => ({ meta: db.prepare(text).run(...params) }),
        all: () => ({ results: db.prepare(text).all(...params) }),
      }),
    }),
    batch: (queries: { all(): unknown }[]) => queries.map((query) => query.all()),
  };
  const { ctx } = host(db);
  const env = { DB: { withSession: () => session } } as unknown as Env;
  return { env, open: () => new WorkspaceDO(ctx, env) };
}

// Poll a FIFO independently of the SQLite positions and persisted statuses.
// Cancellation can target any live position or arrive before admission.
const operation = fc.oneof(
  fc.constant("enqueue"),
  fc.constantFrom("complete", "force-stop", "plan-timeout", "cancel-early", "drain", "speculate"),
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
      const q = workspaceHost(db).open();
      const fifo: Job[] = [];
      const terminal: Job[] = [];
      let generation = 0;
      const dispatch = async (
        item: Job,
        phase: Phase,
        fence = generation,
        head: string | null = null,
      ) => (await q.dispatch(item.run, phase, item[phase], head, phase + "-token", fence)).state;
      const checkClosed = async (item: Job) => {
        for (const phase of ["plan", "apply"] as const)
          assert.equal((await q.admit(item.run, phase, item[phase])).state, "closed");
      };
      const checkQueue = async (blocked = false) => {
        // A waiter can poll before the rightful owner after a release.
        for (const item of [...fifo].reverse()) {
          const first = !blocked && fifo[0] === item;
          assert.equal(
            (await q.admit(item.run, "plan", item.plan)).state,
            first ? "granted" : "waiting",
          );
          if (!first) assert.equal(await dispatch(item, "plan"), "deferred");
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
          if (command === "speculate") {
            const reader = job();
            const { run, plan, apply } = reader;
            assert.equal((await q.admit(run, "plan", plan, true)).state, "granted");
            assert.equal(await dispatch(reader, "plan", generation, "prior"), "deferred");
            assert.equal((await q.admit(run, "plan", plan, true)).state, "granted");
            assert.equal(await dispatch(reader, "plan"), "dispatched");
            assert.equal(q.transfer(run, plan, apply), null);
            q.release(run, "plan", plan, false);
            continue;
          }
          if (command === "drain") {
            db.exec("UPDATE deployment_gate SET enabled=1");
            assert.equal(await dispatch(fifo[0], "plan"), "deferred");
            await checkQueue(true);
            db.exec("UPDATE deployment_gate SET enabled=0");
            continue;
          }
          const index = typeof command === "object" ? command.cancel % fifo.length : 0;
          const item = command === "cancel-early" ? job() : fifo.splice(index, 1)[0];
          const { run, plan, apply } = item;
          terminal.push(item);
          if (command === "plan-timeout") {
            assert.equal(await dispatch(item, "plan"), "dispatched");
            db.exec("UPDATE admission SET expires=0 WHERE state='dispatched'");
            assert.equal(q.executor(run, "plan-token"), null);
            assert.equal(q.busy(), true);
            q.close(run, "plan", plan);
            assert.equal(q.busy(), true);
            q.close(run, "apply", apply);
            q.release(run, "plan", plan, false);
          } else if (command === "complete" || command === "force-stop") {
            if (generation > 0)
              assert.equal(await dispatch(item, "plan", generation - 1), "rejected");
            assert.equal(await dispatch(item, "plan"), "dispatched");
            const reservation = q.transfer(run, plan, apply);
            assert(reservation);
            assert.deepEqual(q.transfer(run, plan, apply), reservation);
            assert.equal(q.transfer(run, apply, apply), null);
            assert.equal(q.executor(run, "plan-token"), null);
            assert.equal(await dispatch(item, "apply"), "rejected");
            assert.equal(q.stateInfo().locked, true);
            assert.equal(q.stateInfo().holder?.id, run);
            assert.equal(q.queuePage().slots[0].receiptId, apply);
            assert.equal(
              await q.reserve({
                workspaceId: "ws-test",
                actor: { kind: "user", id: "owner", name: "Owner", owner: true },
                runId: null,
                receiptId: null,
                maintenance: { expectedHeadId: null, adoptReceiptId: null },
                serial: null,
                lineage: null,
                md5: null,
                outputsHash: null,
                force: false,
              }),
              null,
            );
            await checkQueue(true);
            assert.equal((await q.admit(run, "apply", apply)).state, "granted");
            assert.equal(await dispatch(item, "apply", generation, "prior"), "rejected");
            assert.equal(await dispatch(item, "apply"), "dispatched");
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
            assert.equal(await dispatch(item, "plan"), "rejected");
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

// Owner: execution. One caller with plan access must not take every runner,
// and a full workspace must still answer a repeated create request.
test("a workspace runs 25 speculative plans at once and refuses more than 200 runs", async () => {
  using db = new DatabaseSync(":memory:");
  const { q, env, run } = await runHost(db);
  const plan = (item: Job) => q.admit(item.run, "plan", item.plan, true).then((r) => r.state);
  const jobs = Array.from({ length: 26 }, job);
  for (const [i, item] of jobs.entries())
    assert.equal(await plan(item), i < 25 ? "granted" : "waiting");
  const last = jobs[25];
  // A granted plan that dispatch sends back keeps its place.
  assert.equal(
    (await q.dispatch(jobs[0].run, "plan", jobs[0].plan, "prior", "token", 0)).state,
    "deferred",
  );
  assert.equal(await plan(last), "waiting");
  assert.equal(await plan(jobs[0]), "granted");
  // Speculative plans never take the writer's turn.
  const writer = job();
  assert.equal((await q.admit(writer.run, "plan", writer.plan)).state, "granted");
  const dispatched = await q.dispatch(jobs[1].run, "plan", jobs[1].plan, null, "token", 0);
  assert.equal(dispatched.state, "dispatched");
  // A canceled plan still has a runner until its stop is confirmed.
  q.close(jobs[1].run, "plan", jobs[1].plan);
  assert.equal(await plan(last), "waiting");
  q.release(jobs[1].run, "plan", jobs[1].plan, false, true);
  // A newcomer that asks first cannot overtake the waiting plan.
  const late = job();
  assert.equal(await plan(late), "waiting");
  assert.equal(await plan(last), "granted");
  assert.equal(await plan(late), "waiting");

  const started = new Map<string, unknown>();
  const addressed = new Set<string>();
  const runs = {
    getByName: (name: string) => ({
      snapshot: async () => started.get(name) ?? null,
      async start(record: RunRecord) {
        addressed.add(name);
        if (started.has(name)) return false;
        started.set(name, record);
        const speculative = record.planOnly || record.savePlan;
        await q.admit(record.id, "plan", record.plan.id, speculative);
        return true;
      },
    }),
  };
  const full = { ...env, RUNS: runs } as unknown as Env;
  const start = (runId: string, attrs = {}) =>
    startRun(full, "ws-test", run.creator, run.config, attrs, runId).then((r) => r.id);
  const save = { "save-plan": true };
  const first = id("run");
  assert.equal(await start(first, save), first);
  while (!q.refusesRun("run-new", true)) await plan(job());
  addressed.clear();
  await assert.rejects(start(id("run"), save), { status: 429 });
  // The refused run left nothing behind.
  assert.equal(addressed.size, 0);
  assert.equal(await start(first, save), first);
  // Planners cannot block a change.
  await start(id("run"));
  q.close(last.run, "plan", last.plan);
  await start(id("run"), save);
});

async function runHost(db: DatabaseSync, bindings: Record<string, unknown> = {}) {
  const { open, env: directory } = workspaceHost(db);
  const q = open();
  db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
    SELECT 'ws-test','test',id,'{"terraformVersion":"1.17.3","workingDirectory":"",
      "globalRemoteState":false,"projectRemoteState":false,"assessmentsEnabled":false}' FROM projects;
    INSERT INTO users(id,email,subject,org_role) VALUES
      ('owner','owner@example.test','owner','member'),('creator','creator@example.test','creator','admin');
    INSERT INTO gateway_grants(workspace_id,phase,epoch,digest) VALUES ('ws-test','apply','epoch','digest');`);
  const { ctx, work } = host(db);
  const scope = "access:" + (Math.floor(Date.now() / 1000) + 3600);
  const creator: Principal = { kind: "user", id: "creator", name: "Creator", owner: false, scope };
  const approver: Principal = {
    kind: "user",
    id: "owner",
    name: "owner@example.test",
    owner: true,
    scope,
  };
  type JobRef = Parameters<RunDO["execute"]>[0];
  const jobs: JobRef[] = [];
  const env = {
    ...directory,
    OWNER_EMAIL: approver.name,
    WORKSPACES: { getByName: () => q },
    ...bindings,
    RUN_WORKFLOW: { create: ({ params }: { params: JobRef }) => jobs.push(params) },
    AUDIT: { getByName: () => ({ record: async () => {} }) },
    ORG_HUB: { getByName: () => ({ notify: async () => {} }) },
  } as unknown as Env;
  const config = {
    id: "cv-test",
    ordinal: q.reserveConfiguration(),
    workspaceId: "ws-test",
    createdAt: new Date().toISOString(),
    creator: creator.id,
    autoQueue: false,
    provisional: false,
    speculative: false,
    configKey: "config/ws-test/cv-test.tar.gz",
    digest: await sha256("config"),
  };
  const run = await prepareRun(env, config.workspaceId, creator, config, {});
  return { ctx, q, work, approver, jobs, env, run };
}

test("minimal refresh is refused before dispatch on a workspace pinned to Terraform 1.16.7", async () => {
  using db = new DatabaseSync(":memory:");
  const { env, run } = await runHost(db);
  const prepare = (minimal: boolean) =>
    prepareRun(env, run.workspaceId, run.creator, run.config, { "minimal-refresh": minimal });
  assert.equal((await prepare(true)).options.minimalRefresh, true);
  db.exec(`UPDATE workspaces SET revision=revision+1,
    settings=json_set(settings,'$.terraformVersion','1.16.7') WHERE id='ws-test'`);
  assert.equal((await prepare(false)).terraformVersion, "1.16.7");
  await assert.rejects(prepare(true), { status: 422, message: /1\.16\.7.*minimal refresh/ });
});

// Owner: execution. The workspace may grant a turn while the run still
// expects an acknowledgement. A maintenance window must not reset that clock.
test("an unacknowledged first grant expires across maintenance and eviction", async () => {
  using db = new DatabaseSync(":memory:");
  const { ctx, q, run, env, jobs } = await runHost(db);
  const admit = q.admit.bind(q);
  vi.spyOn(q, "admit").mockImplementationOnce(async (...args) => {
    await admit(...args);
    throw new Error("Admission reply lost");
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await assert.rejects(new RunDO(ctx, env).start(run), /Admission reply lost/);
    db.exec("UPDATE deployment_gate SET enabled=1");
    vi.advanceTimersByTime(119 * 60_000);
    await new RunDO(ctx, env).alarm();
    assert.equal(q.busy(), true);
    db.exec("UPDATE deployment_gate SET enabled=0");
    vi.advanceTimersByTime(60_000);
    const resumed = new RunDO(ctx, env);
    await resumed.alarm();
    assert.deepEqual(jobs, []);
    if (resumed.snapshot()?.stop) await resumed.alarm();
    assert.equal(resumed.snapshot()?.status, "errored");
    assert.equal(q.busy(), false);
  } finally {
    vi.useRealTimers();
  }
});

function artifactBindings() {
  const blobs = new Map<string, Blob>();
  return {
    LOCAL_R2_EMULATION: "1",
    APP_ORIGIN: "https://127.0.0.1",
    PQ_KEK_PRIV_V1: btoa("\0".repeat(32)),
    ARTIFACTS_BUCKET: {
      head: (key: string) => blobs.get(key) ?? null,
      put(key: string, bytes: BlobPart) {
        if (blobs.has(key)) return null;
        const blob = new Blob([bytes]);
        blobs.set(key, blob);
        return blob;
      },
      get(key: string) {
        const blob = blobs.get(key);
        return blob ? Object.assign(new Response(blob), { size: blob.size }) : null;
      },
    },
  };
}

// Owner: history. Run 200 commits, its reply is lost, and the next writer
// archives the page before the first run wakes up to reconcile.
test("a lost append reply cannot duplicate a run across history pages", async () => {
  using db = new DatabaseSync(":memory:");
  const { ctx, q, run, env } = await runHost(db, artifactBindings());
  const append = (ref: string) =>
    indexReference(env, run.workspaceId, { collection: "runs", id: ref, cursor: { position: 0 } });
  const earlier = Array.from({ length: 199 }, (_, i) => "run-" + i);
  for (const ref of earlier) await append(ref);
  const commit = q.compareAndSet.bind(q);
  vi.spyOn(q, "compareAndSet").mockImplementationOnce((...args) => {
    assert(commit(...args));
    throw new Error("Index reply lost");
  });
  await assert.rejects(new RunDO(ctx, env).start(run), /Index reply lost/);
  await append("run-later");
  await new RunDO(ctx, env).alarm();
  assert.deepEqual(q.overview(true).activity, {
    runCount: 201,
    runId: "run-later",
    configurationId: null,
  });
  assert.equal(q.overview(false).activity, null);
  assert.deepEqual(await references(env, run.workspaceId, "runs", 0, 201), {
    total: 201,
    ids: ["run-later", run.id, ...earlier.reverse()],
  });
});

// Owner: execution. Clients repeat a 429 by themselves, and the repeated upload
// succeeds without a run. A backlog would also stop everyone else's uploads.
test("an upload to a full workspace reports its refused run and blocks no later upload", async () => {
  using db = new DatabaseSync(":memory:");
  const { q, env, run } = await runHost(db, {
    ...artifactBindings(),
    RUNS: { getByName: () => ({}) },
  });
  while (!q.refusesRun("run-new", false)) {
    const { run: waiting, plan } = job();
    await q.admit(waiting, "plan", plan);
  }
  const upload = async (n: number, autoQueue: boolean) => {
    const cv = "cv-" + String(n).padStart(16, "0") + "-" + run.workspaceId;
    const configKey = "config/" + run.workspaceId + "/" + cv + ".tar.gz";
    const reserved = { ...run.config, digest: undefined, id: cv, configKey, autoQueue };
    await writeConfiguration(env, reserved);
    await acceptConfiguration(env, reserved, "digest", async () => run.creator);
  };
  for (let n = 0; n < 16; n++) await assert.rejects(upload(n, true), { status: 409 });
  await upload(16, false);
});

// Owner: execution. Upload and apply replies can arrive in a different order
// from version creation. Only the writer chooses the drift baseline.
test("configuration selection survives reordered uploads and older saved plans", async () => {
  // Share immutable manifests. Reopen a fresh workspace for each history.
  using seed = new DatabaseSync(":memory:");
  const bindings = artifactBindings();
  const { env: store, run: fixture } = await runHost(seed, bindings);
  const ws = fixture.workspaceId;
  const version = (n: number) => "cv-" + String(n).padStart(16, "0") + "-" + ws;
  for (let n = 1; n <= 5; n++)
    await writeConfiguration(store, {
      ...fixture.config,
      ordinal: n,
      id: version(n),
      configKey: "config/" + ws + "/" + version(n) + ".tar.gz",
    });
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.tuple(fc.constantFrom("created", "uploaded", "applied"), fc.integer({ min: 1, max: 5 })),
        { minLength: 1, maxLength: 15 },
      ),
      async (events) => {
        using db = new DatabaseSync(":memory:");
        const { open, env } = workspaceHost(db);
        Object.assign(env, bindings, { WORKSPACES: { getByName: open } });
        for (let n = 1; n <= 5; n++) assert.equal(open().reserveConfiguration(), n);
        let available = 0,
          current = 0,
          applied = 0;
        for (const [type, ordinal] of events) {
          const q = open();
          const ref = { id: version(ordinal), ordinal };
          if (type === "applied") {
            const { run, apply } = job();
            const commit = () =>
              q.recordConfiguration({
                type,
                ...ref,
                runId: run,
                receiptId: apply,
                complete: true,
              });
            await q.admit(run, "apply", apply);
            await q.dispatch(run, "apply", apply, null, "token", 0);
            commit();
            q.release(run, "apply", apply, false);
            assert.throws(commit, /active apply/);
            applied = ordinal;
          } else if (type === "created") {
            await indexReference(env, ws, {
              collection: "configurations",
              id: ref.id,
              ordinaryOrdinal: ordinal,
            });
          } else q.recordConfiguration({ type, ...ref });
          current = Math.max(current, ordinal);
          if (type !== "created") available = Math.max(available, ordinal);
          assert.equal(open().overview(true).activity?.configurationId, version(current));
          for (const [committed, expected] of [
            [false, available],
            [true, applied],
          ] as const) {
            const choice = defaultConfiguration(env, ws, committed);
            if (expected) assert.equal((await choice).id, version(expected));
            else await assert.rejects(choice, /No configuration is available/);
          }
        }
      },
    ),
  );
}, 15000);

async function loseTransfer(db: DatabaseSync, policy?: "scheduled" | "auto-apply") {
  const { ctx, q, work, approver, jobs, env, run } = await runHost(db, {
    RUNNERS: { getByName: () => receiver },
  });
  if (policy) {
    const slot = "scheduled:60";
    const previous = job();
    await q.admit(previous.run, "apply", previous.apply);
    await q.dispatch(previous.run, "apply", previous.apply, null, "previous", 0);
    q.recordConfiguration({
      type: "applied",
      id: run.config.id,
      ordinal: run.config.ordinal,
      runId: previous.run,
      receiptId: previous.apply,
      complete: true,
    });
    q.release(previous.run, "apply", previous.apply, false);
    run.id = await systemRunId(run.workspaceId, "scheduled", slot);
    run.creator = { id: "system-scheduled", name: "Terroir", kind: "organization", owner: false };
    run.automation = "scheduled";
    run.autoApply = policy === "auto-apply";
    db.prepare(`UPDATE schedules SET scheduled_cron='* * * * *',auto_apply=?,pending_kind='scheduled',pending_policy=?,
      pending_slot=?, pending_run=?, pending_revision=revision, failures=4`).run(
      +run.autoApply,
      policy,
      slot,
      run.id,
    );
  }
  const artifacts = planArtifacts(run.workspaceId, run.id, run.plan.id);
  const savedPlan: SavedPlan = {
    planKey: artifacts.plan,
    planJsonKey: artifacts["plan-json"],
    lockKey: artifacts.lock,
    planDigest: await sha256("plan"),
    lockDigest: await sha256("lock"),
    platform: "linux_amd64",
    imageDigest: "sha256:" + (await sha256("image")),
  };
  const result: PhaseResult = {
    started: true,
    exitCode: 0,
    hasChanges: true,
    resourceAdditions: 1,
    resourceChanges: 0,
    resourceDestructions: 0,
    resourceReplacements: 0,
    resourceImports: 0,
  };
  const accepted: { receiptId: string; fence?: string; savedPlan?: SavedPlan }[] = [];
  let finished = false;
  const receiver = {
    async execute({ runId, phase, token, receiptId, savedPlan: approved }: PhaseSpec) {
      if (phase === "plan") {
        // Only the digests of a runner result count. Its object names do not.
        const other = {
          planKey: "runs/ws-other/plan",
          planJsonKey: "logs/other",
          lockKey: "other",
        };
        return { ...result, savedPlan: { ...savedPlan, ...other } };
      }
      const fence = q.executor(runId, await sha256(token))?.receiptId;
      accepted.push({ receiptId, fence, savedPlan: approved });
      throw new Error("Runner accepted the command but the reply was lost");
    },
    async inspect(receiptId: string) {
      return finished && receiptId === accepted[0]?.receiptId ? result : null;
    },
  };

  const actor = new RunDO(ctx, env);
  await actor.start(run);
  await actor.alarm();
  await actor.execute(jobs.shift()!);
  // A lost transfer reply must not restart the decision window later
  // than the workspace will hold the writer.
  const transfer = q.transfer.bind(q);
  vi.spyOn(q, "transfer").mockImplementationOnce((...args) => {
    assert(transfer(...args));
    throw new Error("Transfer reply lost");
  });
  await assert.rejects(actor.alarm(), /Transfer reply lost/);
  return {
    ctx,
    env,
    run,
    q,
    work,
    approver,
    jobs,
    savedPlan,
    accepted,
    finish() {
      finished = true;
    },
  };
}

const changed: PhaseResult = {
  started: true,
  exitCode: 0,
  hasChanges: true,
  resourceAdditions: 1,
  resourceChanges: 0,
  resourceDestructions: 0,
  resourceReplacements: 0,
  resourceImports: 0,
};
const planned = {
  ...changed,
  savedPlan: {
    planKey: "plan",
    planJsonKey: "json",
    lockKey: "lock",
    planDigest: "plan",
    lockDigest: "lock",
    platform: "linux_amd64",
    imageDigest: "image",
  },
} satisfies PhaseResult;

// Owner: execution. A person approves a plan that shows one resource of two.
// The next scheduled run must not apply the other one without asking.
test.each([
  ["a full plan", {}, "applied"],
  ["targets", { "target-addrs": ["terraform_data.one"] }, "planned"],
  ["a refresh-only plan", { "refresh-only": true }, "planned"],
  ["a destroy plan", { "is-destroy": true }, "planned"],
  ["run variables", { variables: [{ key: "size", value: "1" }] }, "planned"],
] as const)("after %s, a scheduled run ends as %s", async (_, attrs, expected) => {
  using db = new DatabaseSync(":memory:");
  const { ctx, env, run, approver, jobs } = await runHost(db, {
    RUNNERS: {
      getByName: () => ({
        execute: async ({ phase }: PhaseSpec) => (phase === "plan" ? planned : changed),
      }),
    },
    PQ_KEK_PRIV_V1: btoa("\0".repeat(32)),
  });
  db.exec(`UPDATE workspaces SET settings=json_set(settings,'$.allowDestroyPlan',json('true'));
    UPDATE schedules SET scheduled_cron='* * * * *',auto_apply=1;`);
  const settle = async (actor: RunDO, until: string) => {
    for (let i = 0; i < 12 && actor.snapshot()?.status !== until; i++) {
      await actor.alarm();
      const next = jobs.shift();
      if (next) await actor.execute(next);
    }
    return actor.snapshot()?.status;
  };
  const manual = new RunDO(ctx, env);
  await manual.start(await prepareRun(env, run.workspaceId, run.creator, run.config, attrs));
  assert.equal(await settle(manual, "planned"), "planned");
  assert(await manual.confirm(approver));
  assert.equal(await settle(manual, "applied"), "applied");

  const tick = async (slot: string) => {
    const runId = await systemRunId(run.workspaceId, "scheduled", slot);
    db.prepare(`UPDATE schedules SET pending_kind='scheduled',pending_policy='auto-apply',
      pending_slot=?,pending_run=NULL,pending_revision=revision`).run(slot);
    const system: Principal = {
      id: "system-scheduled",
      name: "Terroir",
      kind: "organization",
      owner: false,
    };
    const { ctx } = host(new DatabaseSync(":memory:"));
    const record = await prepareRun(
      env,
      run.workspaceId,
      system,
      run.config,
      { "auto-apply": true },
      runId,
      { kind: "scheduled" },
    );
    const actor = new RunDO(ctx, env);
    await actor.start(record);
    return { actor, status: await settle(actor, "applied") };
  };
  const { actor, status } = await tick("scheduled:60");
  assert.equal(status, expected);
  if (expected === "applied") return;
  // Nobody may be around to decide. The schedule can still be paused. After an approval, automatic applies resume.
  assert.equal(db.prepare("SELECT policy_editable AS ok FROM schedules").get()?.ok, 1);
  assert(await actor.confirm(approver));
  assert.equal(await settle(actor, "applied"), "applied");
  assert.equal((await tick("scheduled:120")).status, "applied");
});

// Owner: execution. The runner asks once more after a slow terraform init.
// A member removed in that window must not get their code run.
test("a removed member's dispatched plan cannot start Terraform", async () => {
  using db = new DatabaseSync(":memory:");
  const answers: boolean[] = [];
  let actor!: RunDO;
  const { ctx, env, run, jobs } = await runHost(db, {
    RUNS: { getByName: () => actor },
    RUNNERS: {
      getByName: () => ({
        async execute({ workspaceId, runId, phase, receiptId }: PhaseSpec) {
          const ask = () => livePhase(env, workspaceId, runId, phase, receiptId);
          answers.push(await ask());
          db.exec("UPDATE users SET disabled=1 WHERE id='creator'");
          answers.push(await ask());
          return planned;
        },
      }),
    },
  });
  actor = new RunDO(ctx, env);
  await actor.start(run);
  await actor.alarm();
  await actor.execute(jobs.shift()!);
  assert.deepEqual(answers, [true, false]);
});

// Owner: execution. Even the plan tombstone can disappear before recovery.
test.each(["scheduled", "auto-apply"] as const)(
  "a lost transfer and expired decision do not pause %s",
  async (policy) => {
    using db = new DatabaseSync(":memory:");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { ctx, env, run, q, jobs } = await loseTransfer(db, policy);
      vi.advanceTimersByTime(run.approvalDays * 86_400_000 + 300_000);
      assert.equal(q.busy(), false);
      if (policy === "auto-apply") {
        vi.advanceTimersByTime(67 * 86_400_000);
        assert.equal(q.busy(), false);
        assert.equal((await q.admit(run.id, "apply", run.apply.id)).state, "closed");
      }
      const resumed = new RunDO(ctx, env);
      for (let i = 0; i < 4 && !resumed.snapshot()?.published; i++) await resumed.alarm();
      assert.equal(resumed.snapshot()?.status, "discarded");
      assert.deepEqual(jobs, []);
      assert.deepEqual(
        { ...db.prepare("SELECT pending_slot, failures, paused FROM schedules").get() },
        { pending_slot: null, failures: 4, paused: 0 },
      );
      vi.advanceTimersByTime(67 * 86_400_000);
      assert.equal(q.busy(), false);
      assert.equal(db.prepare("SELECT 1 FROM admission WHERE runId=?").get(run.id), undefined);
    } finally {
      vi.useRealTimers();
    }
  },
);

// Owner: execution. A deployment between approval and dispatch must drain
// and resume the same approval, even when its Workflow already returned.
test("a deferred apply keeps its approval across restart and resumes under the same fence", async () => {
  using db = new DatabaseSync(":memory:");
  const now = Date.now();
  using clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { ctx, env, run, q, work, approver, jobs, savedPlan, accepted, finish } =
    await loseTransfer(db);
  clock.mockReturnValue(now + 10 * 60_000);
  const actor = new RunDO(ctx, env);
  await actor.alarm();
  assert.equal(actor.snapshot()?.decisionDeadline, now + run.approvalDays * 86_400_000);
  const pins = actor.snapshot()?.pins;
  assert(pins);
  assert(await actor.confirm(approver));
  await actor.alarm();

  const jobRef = jobs.shift()!;
  db.exec("UPDATE deployment_gate SET enabled=1");
  await actor.execute(jobRef);
  await actor.execute(jobRef);
  await actor.alarm();
  assert.equal(actor.snapshot()?.status, "confirmed");
  assert.equal(actor.snapshot()?.apply.dispatch.stage, "deferred");
  assert.equal(q.deploymentBlocker(), null);
  assert.equal(q.stateInfo().holder?.id, run.id);
  assert.deepEqual(accepted, []);
  db.exec("UPDATE deployment_gate SET enabled=0");
  const resumed = new RunDO(ctx, env);
  assert.deepEqual(resumed.snapshot()?.confirmedBy, approver);
  assert.deepEqual(resumed.snapshot()?.pins, pins);
  // A redelivered Workflow cannot bypass the alarm's admission check.
  await resumed.execute(jobRef);
  assert.equal(resumed.snapshot()?.apply.dispatch.stage, "deferred");
  await resumed.alarm();
  await Promise.all(work);
  assert.equal(resumed.snapshot()?.status, "applying");
  assert.equal(resumed.snapshot()?.apply.dispatch.stage, "sent");
  // After a lost reply neither a Workflow replay nor a restarted alarm
  // may start another apply. Both can only inspect the original receipt.
  const replay = new RunDO(ctx, env);
  await replay.execute(jobRef);
  await replay.alarm();
  assert.equal(replay.snapshot()?.status, "applying");
  assert.equal(replay.snapshot()?.stop, undefined);
  finish();
  await replay.alarm();
  await replay.alarm();
  assert.deepEqual(accepted, [{ receiptId: run.apply.id, fence: run.apply.id, savedPlan }]);
  assert.equal(replay.snapshot()?.status, "applied");
  assert.equal(replay.snapshot()?.apply.result?.resourceAdditions, 1);
  assert.equal(q.deploymentBlocker(), null);
});

// Owner: execution. A move must reach work that the queue no longer lists, and
// it must never interrupt an apply that can already have changed something.
test("a run stops when its workspace moves, unless its apply has started", async () => {
  const move = (db: DatabaseSync) =>
    db.exec(`INSERT INTO projects(id,name) VALUES('other','Other');
      UPDATE workspaces SET project_id='other',revision=revision+1`);
  const settle = async (actor: RunDO) => {
    for (let i = 0; i < 4 && !actor.snapshot()?.published; i++) await actor.alarm();
    const r = actor.snapshot();
    assert.equal(r?.status, "canceled");
    assert.match(r?.decisions?.at(-1)?.reason ?? "", /moved/);
  };
  {
    // The move happens between the queue grant and the start of the plan. The
    // requester is an organization admin, so their rights do not change with it.
    using db = new DatabaseSync(":memory:");
    const executed: unknown[] = [];
    const { ctx, env, run, q, jobs } = await runHost(db, {
      RUNNERS: { getByName: () => ({ execute: async (spec: unknown) => executed.push(spec) }) },
    });
    const actor = new RunDO(ctx, env);
    await actor.start(run);
    await actor.alarm();
    move(db);
    await actor.execute(jobs.shift()!);
    await settle(actor);
    assert.deepEqual(executed, []);
    assert.equal(q.busy(), false);
  }
  {
    // The cancellation can meet a run that the new project already queued.
    using db = new DatabaseSync(":memory:");
    const { ctx, env, run, approver } = await runHost(db);
    move(db);
    const actor = new RunDO(ctx, env);
    await actor.start({ ...run, projectId: "other" });
    await actor.cancelMoved(approver, true);
    assert.equal(actor.snapshot()?.stop, undefined);
  }
  {
    // A running plan loses its access with the move, before it has stopped.
    using db = new DatabaseSync(":memory:");
    let token = "";
    const { ctx, env, run, jobs, q } = await runHost(db, {
      RUNNERS: {
        getByName: () => ({
          async execute(spec: PhaseSpec) {
            token = spec.token;
          },
          inspect: async () => null,
        }),
      },
    });
    const id = "run-" + "a".repeat(16);
    const actor = new RunDO(ctx, env);
    Object.assign(env, { RUNS: { getByName: () => actor } });
    await actor.start({ ...run, id });
    await actor.alarm();
    await actor.execute(jobs.shift()!);
    assert.equal((await authorizeExecutor(env, token))?.runId, id);
    assert.equal(q.applying(), false);
    move(db);
    assert.equal(await authorizeExecutor(env, token), null);
  }
  {
    using db = new DatabaseSync(":memory:");
    const { ctx, env, q, accepted } = await loseTransfer(db);
    const actor = new RunDO(ctx, env);
    await actor.alarm();
    assert.equal(actor.snapshot()?.status, "planned");
    move(db);
    await actor.alarm();
    await settle(actor);
    assert.deepEqual(accepted, []);
    assert.equal(q.busy(), false);
  }
  {
    using db = new DatabaseSync(":memory:");
    const { ctx, env, q, approver, jobs, finish } = await loseTransfer(db);
    const actor = new RunDO(ctx, env);
    await actor.alarm();
    assert.equal(q.applying(), false);
    assert(await actor.confirm(approver));
    await actor.alarm();
    await actor.execute(jobs.shift()!);
    assert.equal(q.applying(), true);
    await actor.cancelMoved(approver);
    assert.equal(actor.snapshot()?.stop, undefined);
    finish();
    await actor.alarm();
    await actor.alarm();
    assert.equal(actor.snapshot()?.status, "applied");
    assert.equal(q.applying(), false);
    // An apply that may still be running keeps the workspace in its project.
    const { run, apply } = job();
    await q.admit(run, "apply", apply);
    await q.dispatch(run, "apply", apply, null, "token", 0);
    q.close(run, "apply", apply);
    assert.equal(q.applying(), true);
    q.release(run, "apply", apply, true);
    assert.equal(q.applying(), true);
    q.markStopped(apply);
    assert.equal(q.applying(), false);
  }
});

// Owner: state. A stalled upload must neither block a newer checkpoint from
// this apply nor win by completing first. Outbox decisions survive eviction.
test.each(["before", "after"])(
  "a displaced checkpoint finishes %s its successor",
  async (order) => {
    using db = new DatabaseSync(":memory:");
    const { open, env } = workspaceHost(db);
    const ws = id("ws");
    const { run, apply } = job();
    const actor: Principal = {
      id: run,
      kind: "executor",
      name: "Terraform",
      owner: false,
      tokenId: apply,
    };
    const q = open();
    assert.equal((await q.admit(run, "apply", apply)).state, "granted");
    assert.equal((await q.dispatch(run, "apply", apply, null, "proof", 0)).state, "dispatched");
    assert.equal(q.backendLock(apply, actor, { ID: "tf" }).denied, false);
    const generation = q.lockGeneration();
    assert(generation);

    const reserve = async (serial: number, lineage = "lineage") => {
      const body = new TextEncoder().encode(JSON.stringify({ version: 4, serial, lineage }));
      const checkpoint = await withUpload(env, ws, body, "checkpoint", (file) => file.evidence());
      return open().reserve({
        workspaceId: ws,
        actor,
        runId: run,
        receiptId: apply,
        lockId: "tf",
        expectedGeneration: generation,
        expectedHeadId: null,
        checkpoint,
        md5: checkpoint.md5,
        force: false,
        serial: null,
        lineage: null,
        outputsHash: null,
      });
    };
    const first = await reserve(1);
    assert(first?.writing);
    assert.equal(await reserve(0), null);
    assert.equal(await reserve(2, "other"), null);
    const next = await reserve(2);
    assert(next?.writing);

    // Interrupt publication after each local commit. Read both histories
    // directly through a new actor while the archive is still unavailable.
    const unavailable = new Error("Archive unavailable");
    Object.defineProperty(env, "STATE_BUCKET", {
      get() {
        throw unavailable;
      },
    });
    const finish = (ticket: WritingTicket) =>
      open().finishWrite(ticket.id, ticket.writing.sha256, true);
    for (const ticket of order === "before" ? [first, next] : [next, first])
      await assert.rejects(finish(ticket), unavailable);
    assert.equal(await finish(first), null);
    assert.deepEqual(await open().reserveRecovery(ws, actor, apply, first.writing), {
      publishedId: first.id,
    });
    assert.equal(open().head()?.id, next.id);
    for (const expected of [first, next]) {
      const staged = expected === first;
      const page = await open().history(ws, staged, 1, 10);
      assert.equal(page.total, 1);
      assert.equal(page.items[0].id, expected.id);
      assert.equal(page.items[0].sha256, expected.writing.sha256);
    }
  },
);

// Owner: execution. Reopening admission or losing an upgrade pin between
// the workspace grant and the Workflow dispatch cannot revive the old run.
test("only the pinned bootstrap plan and apply cross the maintenance barrier", async () => {
  using db = new DatabaseSync(":memory:");
  const { env, open } = workspaceHost(db);
  env.TERROIR_VERSION = "0.0.2";
  const scope = {
    workspaceId: "ws-1",
    ownerId: "owner",
    configurationId: "cv-1",
    digest: await sha256("config"),
    upgradeId: "upgrade-1",
  };
  const run = id("run");
  const plan = id("receipt") + "-" + Date.now();
  const apply = id("receipt") + "-" + Date.now();
  const upgrade = {
    phase: "configuring",
    revision: 1,
    release: env.TERROIR_VERSION,
    id: scope.upgradeId,
    runId: run,
    configurationId: scope.configurationId,
    workspaceId: scope.workspaceId,
    ownerId: scope.ownerId,
    configDigest: scope.digest,
  };
  db.prepare("UPDATE deployment_gate SET enabled=1, revision=1, active_upgrade=?").run(
    JSON.stringify(upgrade),
  );
  const q = open();
  assert.equal((await q.admit(id("run"), "plan", plan, false, scope)).state, "closed");
  assert.equal(
    (await q.admit(run, "plan", plan, false, { ...scope, digest: await sha256("other") })).state,
    "closed",
  );
  assert.equal((await q.admit(run, "plan", plan, false, scope)).state, "granted");
  assert.equal(
    (await q.dispatch(run, "plan", plan, null, "token", 0, 60, true, scope)).state,
    "dispatched",
  );
  assert(q.transfer(run, plan, apply));
  assert.equal((await q.admit(run, "apply", apply, false, scope)).state, "granted");
  db.exec("UPDATE deployment_gate SET enabled=0,revision=2,active_upgrade=NULL");
  assert.equal(
    (await open().dispatch(run, "apply", apply, null, "token", 0, 60, true, scope)).state,
    "rejected",
  );
  assert.equal(q.livePhase(run, "apply", apply), false);
});

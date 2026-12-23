import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { actorState } from "../actor.fixture";
import type { Env, Principal } from "../platform";
import { RunDO } from "./actor";
import type { RunRecord } from "./model";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
}));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const alex: Principal = { kind: "user", id: "alex", name: "Alex", owner: false };

// A run whose audit entries fail until `allow` lets them through.
function setup(record: object = {}) {
  const { ctx, alarm } = actorState(new DatabaseSync(":memory:"));
  Object.assign(ctx, { getWebSockets: () => [] });
  const entries: string[] = [];
  const started: string[] = [];
  let write: (action: string) => Promise<void> = async () => {
    throw new Error("Overloaded");
  };
  const workspace = {
    admit: async () => ({ state: "granted", grantedAt: Date.now() }),
    generation: async () => 0,
    readRecord: async () => ({ version: 0, value: null }),
    compareAndSet: async () => true,
    close: async () => {},
    release: async () => null,
  };
  const env = {
    AUDIT: {
      getByName: () => ({
        record: async (event: { action: string }) => {
          await write(event.action);
          entries.push(event.action);
        },
      }),
    },
    ORG_HUB: { getByName: () => ({ notify: async () => {} }) },
    WORKSPACES: { getByName: () => workspace },
    RUN_WORKFLOW: { create: async ({ id }: { id: string }) => void started.push(id) },
  } as unknown as Env;
  const run = new RunDO(ctx, env);
  const receipt = (id: string) => ({ id, timeoutMinutes: 60, dispatch: { stage: "queued" } });
  const base = {
    id: "run-1",
    workspaceId: "ws-1",
    status: "pending",
    phase: "plan",
    createdAt: new Date().toISOString(),
    creator: alex,
    admissionGeneration: 0,
    timestamps: {},
    plan: receipt("plan-1"),
    apply: receipt("apply-1"),
  };
  const allow = (next: typeof write) => (write = next);
  const full = { ...base, ...record } as unknown as RunRecord;
  return { run, record: full, ctx, alarm, entries, started, allow };
}

test("a run starts while its first audit entry waits, and keeps a cancel from that time", async () => {
  const { run, record, alarm, entries, started, allow } = setup();
  await run.start(record);
  await run.alarm();
  expect(started).toEqual(["plan-1"]);
  expect(entries).toEqual([]);
  expect(alarm()! - Date.now()).toBeLessThanOrEqual(30_000);
  allow(async (action) => {
    if (action === "run.created") expect(await run.cancel("canceled", alex)).toBe(true);
  });
  await run.alarm();
  await run.alarm().catch(() => {});
  expect(run.snapshot()!.stop).toBe("canceled");
  expect(entries.slice(0, 2)).toEqual(["run.created", "run.cancel"]);
});

test("nobody waits longer for an approval, and no apply starts, because an entry is missing", async () => {
  const waiting = {
    status: "planned",
    phase: "apply",
    decisionDeadline: Date.now() + 86400_000,
    pendingCreateEvent: true,
    pendingPlanEvent: true,
  };
  const { run, record, ctx, alarm, entries, started, allow } = setup(waiting);
  ctx.storage.kv.put("run", record);
  await expect(run.alarm()).rejects.toThrow("Overloaded");
  expect(alarm()! - Date.now()).toBeLessThanOrEqual(30_000);
  expect(await run.confirm(alex)).toBe(true);
  await expect(run.alarm()).rejects.toThrow("Overloaded");
  allow(async (action) => {
    if (action === "run.confirmed") throw new Error("Overloaded");
  });
  await expect(run.alarm()).rejects.toThrow("Overloaded");
  await expect(run.alarm()).rejects.toThrow("Overloaded");
  expect(started).toEqual([]);
  allow(async () => {});
  await run.alarm();
  expect(entries).toEqual(["run.created", "run.planned", "run.confirmed"]);
  expect(started).toEqual(["apply-1"]);
});

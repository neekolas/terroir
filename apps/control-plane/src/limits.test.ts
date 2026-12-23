import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { directorySchema } from "../../../tests/d1";
import { audit, AuditSinkDO, readRunEvents, recordAgentCall, type RunEventType } from "./events";
import { newToken } from "./identity/credentials";
import { registerOAuth } from "./identity/oauth";
import { registerTrust } from "./identity/trust";
import worker from "./index";
import { network } from "./limits";
import { ApiError, type AppEnv, type Env, type Principal } from "./platform";
import { authorizeExecutor } from "./runs/model";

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
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const issuer = "https://token.actions.githubusercontent.com";
const origin = "https://tf.example.test";
const production = `INSERT INTO workspaces(id,name,project_id,settings)
  SELECT 'ws-real','production',id,'{"globalRemoteState":false,"projectRemoteState":false,
    "assessmentsEnabled":false}' FROM projects LIMIT 1`;

function sink(db: DatabaseSync) {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    kv: {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => values.set(key, value),
      delete: (key: string) => values.delete(key),
    },
    sql: {
      exec(text: string, ...params: SQLInputValue[]) {
        const rows = db.prepare(text).all(...params);
        return { toArray: () => rows };
      },
    },
    transactionSync: (fn: () => unknown) => fn(),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
  };
  const actor = new AuditSinkDO({ storage } as unknown as DurableObjectState, {} as unknown as Env);
  return { actor, alarm: () => alarm };
}

function directory(db: DatabaseSync, audit: AuditSinkDO, allowed = () => true) {
  const query = (sql: string, ...args: SQLInputValue[]) => ({
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  const session = {
    prepare: (sql: string) => ({
      ...query(sql),
      bind: (...args: SQLInputValue[]) => query(sql, ...args),
    }),
    batch: (queries: { all(): unknown }[]) => Promise.all(queries.map((q) => q.all())),
  };
  return {
    APP_ORIGIN: origin,
    ORG_NAME: "acme",
    DB: { withSession: () => session },
    AUDIT: { getByName: () => audit },
    TOKEN_LIMIT: { limit: async () => ({ success: allowed() }) },
  } as unknown as Env;
}

const app = new Hono<AppEnv>();
app.onError((e, c) =>
  c.json({ error: e.message }, e instanceof ApiError ? (e.status as 400) : 500),
);
registerOAuth(app);
registerTrust(app);

function redeem(env: Env, code: string) {
  return app.request(
    "/oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: "terraform-cli",
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://localhost:10000/login",
        code_verifier: "v".repeat(43),
      }),
    },
    env,
  );
}

// Owner: audit. Without this, a flood of rejected logins buries real events
// and blocks the store that every change must write to first.
test("repeated anonymous denials leave two events, and none once the address is limited", async () => {
  using db = new DatabaseSync(":memory:");
  using events = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  vi.useFakeTimers({ toFake: ["Date"] });
  const { actor, alarm } = sink(events);
  let allowed = true;
  const env = directory(db, actor, () => allowed);
  const rows = () =>
    events
      .prepare("SELECT body FROM pending ORDER BY seq")
      .all()
      .map((row) => JSON.parse(String(row.body)));

  for (let i = 0; i < 40; i++) expect((await redeem(env, "made-up-" + i)).status).toBe(400);
  // The first denial is visible at once.
  expect(rows()).toMatchObject([{ action: "auth.cli_login_failed", target: "terraform-cli" }]);
  expect(events.prepare("SELECT * FROM intents").all()).toEqual([]);

  allowed = false;
  expect((await redeem(env, "made-up")).status).toBe(429);
  expect(
    (await app.request("/api/v1/ci/token-exchange", { method: "POST", body: "{}" }, env)).status,
  ).toBe(429);
  expect(rows()).toHaveLength(1);

  vi.advanceTimersByTime(61_000);
  // Archiving needs R2. Stop there, after the repeats were counted.
  await actor.alarm().catch(() => {});
  expect(rows()).toHaveLength(2);
  expect(rows()[1]).toMatchObject({
    action: "auth.cli_login_failed",
    details: { reason: "invalid_grant", repeats: 39 },
  });
  expect(events.prepare("SELECT * FROM denials").all()).toEqual([]);
  expect(alarm()).not.toBeNull();
});

test("a person sees what their own agents did for seven days, with repeated calls counted", async () => {
  using events = new DatabaseSync(":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  const { actor } = sink(events);
  const env = { ORG_NAME: "acme", AUDIT: { getByName: () => actor } } as unknown as Env;
  const agent = (id: string): Principal => ({
    kind: "agent",
    id,
    name: id,
    owner: false,
    agent: "Helper",
  });
  const settle = async () => {
    vi.advanceTimersByTime(61_000);
    // Archiving needs R2. Stop there, after the repeats were counted.
    await actor.alarm().catch(() => {});
  };
  for (let i = 0; i < 5; i++)
    await recordAgentCall(env, agent("alex"), "get_run", "run-a", { status: 200 });
  await recordAgentCall(env, agent("sam"), "get_run", "run-a", { status: 200 });
  const last = new Date().toISOString();
  await settle();
  await recordAgentCall(env, agent("alex"), "approve_run", "run-a", { status: 403 });
  expect(actor.agentActivity("alex")).toMatchObject({
    calls: [
      { tool: "approve_run", target: "run-a", outcome: "refused", calls: 1, agent: "Helper" },
      { tool: "get_run", outcome: "ok", calls: 5 },
    ],
    next: null,
  });
  // The numbers of the rows do not show how much others do.
  expect(actor.agentActivity("sam").calls).toMatchObject([{ seq: 1, calls: 1, at: last }]);
  // Two agents of one person, and the same call a minute later.
  for (const name of ["Other", "Helper"])
    await recordAgentCall(env, { ...agent("sam"), agent: name }, "get_run", "run-a", {
      status: 200,
    });
  vi.advanceTimersByTime(61_000);
  await recordAgentCall(env, agent("sam"), "get_run", "run-a", { status: 200 });
  expect(actor.agentActivity("sam").calls.map((call) => [call.seq, call.agent])).toEqual([
    [4, "Helper"],
    [3, "Helper"],
    [2, "Other"],
    [1, "Helper"],
  ]);

  // Not even the count tells a hidden workspace from a missing one.
  vi.advanceTimersByTime(61_000);
  for (const status of [404, 403])
    await recordAgentCall(env, agent("kim"), "get_workspace", "acme", { status });
  expect(actor.agentActivity("kim").calls).toMatchObject([{ outcome: "refused", calls: 2 }]);

  vi.advanceTimersByTime(6 * 86400_000);
  for (let i = 0; i < 40; i++)
    await recordAgentCall(env, agent("alex"), "get_run", "run-" + i, { status: 200 });
  const first = actor.agentActivity("alex");
  const rest = actor.agentActivity("alex", first.next!);
  const targets = [...first.calls, ...rest.calls].map((call) => call.target);
  expect(targets).toEqual([
    ...Array.from({ length: 40 }, (_, i) => "run-" + (39 - i)),
    "run-a",
    "run-a",
  ]);
  expect(rest.next).toBeNull();

  vi.advanceTimersByTime(86400_000);
  await recordAgentCall(env, agent("sam"), "connect", "acme", { status: 403 });
  expect(actor.agentsLastUsed().map((row) => row.person)).toEqual(["alex", "kim"]);
  expect(actor.agentActivity("sam").calls).toMatchObject([{ tool: "connect" }]);
  await settle();
  const kept = events.prepare("SELECT count(*) AS n FROM agent_calls WHERE person=?");
  expect(kept.get("alex")).toEqual({ n: 40 });

  // A busy agent pushes out only what the same person's agents did.
  await recordAgentCall(env, agent("sam"), "get_run", "run-a", { status: 200 });
  for (let i = 0; i < 2100; i++)
    await recordAgentCall(env, agent("alex"), "get_run", "run-" + i, { status: 404 });
  expect(kept.get("alex")).toEqual({ n: 2000 });
  expect(kept.get("sam")).toEqual({ n: 2 });
});

test("an agent that comes back gets every run event once, or is told that some are gone", async () => {
  using events = new DatabaseSync(":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  const { actor } = sink(events);
  const env = {
    ORG_NAME: "acme",
    AUDIT: { getByName: () => actor },
    ORG_HUB: { getByName: () => ({ notify: async () => {} }) },
  } as unknown as Env;
  const person: Principal = { kind: "user", id: "alex", name: "alex", owner: false };
  const publish = (action: string, run: string, details: object = {}) =>
    audit(env, person, "run." + action, run, { workspaceId: "ws-a", ...details });
  const follow = async (type: RunEventType, after: string | null, filter = {}, limit = 3) => {
    const runs: string[] = [];
    let page;
    do {
      page = await readRunEvents(env, { type, after, limit, ...filter });
      runs.push(...page.events.map(({ run }) => run));
      after = page.cursor;
    } while (page.hasMore);
    return { runs, after, truncated: page.truncated };
  };

  await publish("errored", "run-before");
  const start = await follow("run.failed", null);
  expect(start).toMatchObject({ runs: [], truncated: false });

  for (let i = 0; i < 7; i++) await publish("errored", "run-" + i);
  await publish("errored", "run-other", { workspaceId: "ws-b" });
  await publish("planned", "run-waiting");
  await publish("planned_and_finished", "run-drift", { planOnly: true, drift: true });
  await publish("planned_and_finished", "run-plan", { planOnly: true });
  await publish("applied", "run-applied");
  const all = [0, 1, 2, 3, 4, 5, 6].map((i) => "run-" + i);
  const failed = await follow("run.failed", start.after);
  expect(failed.runs).toEqual([...all, "run-other"]);
  expect((await follow("run.failed", failed.after)).runs).toEqual([]);
  expect((await follow("run.failed", start.after, { workspaceId: "ws-a" })).runs).toEqual(all);
  const since = (type: RunEventType, filter = {}) => follow(type, start.after, filter);
  expect((await since("run.needs_approval")).runs).toEqual(["run-waiting"]);
  expect((await since("run.completed")).runs).toEqual(["run-drift", "run-plan", "run-applied"]);
  expect((await since("run.completed", { skipPlanOnly: true })).runs).toEqual(["run-applied"]);
  expect((await since("workspace.drift_detected", { skipPlanOnly: true })).runs).toEqual([
    "run-drift",
  ]);

  // Archiving needs R2. Stop there, after old events were removed.
  vi.advanceTimersByTime(4 * 86400_000);
  await publish("errored", "run-late");
  vi.advanceTimersByTime(4 * 86400_000);
  await actor.alarm().catch(() => {});
  expect(await since("run.failed")).toMatchObject({ runs: ["run-late"], truncated: true });
  expect(await follow("run.failed", failed.after)).toMatchObject({
    runs: ["run-late"],
    truncated: false,
  });
  for (const cursor of ["999", "-1", "1e3", "0 OR 1", ""])
    expect(await follow("run.failed", cursor)).toMatchObject({ runs: [], truncated: true });
});

test("a GitHub job without a rule gets one answer for existing and missing workspaces", async () => {
  using db = new DatabaseSync(":memory:");
  using events = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec(production);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "k", use: "sig" };
  vi.stubGlobal("fetch", async () => Response.json({ keys: [key] }));
  const jwt = await new SignJWT({
    actor: "a",
    sha: "s",
    run_id: "1",
    run_attempt: "1",
    jti: "j",
    repository: "outside/repo",
  })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(issuer)
    .setAudience(origin)
    .setSubject("repo:outside/repo")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  const env = directory(db, sink(events).actor);
  const ask = async (workspace: string, fields: object) => {
    const body = JSON.stringify({ jwt, workspace, permission: "plan", ...fields });
    const response = await app.request("/api/v1/ci/token-exchange", { method: "POST", body }, env);
    return [response.status, await response.json()];
  };
  for (const fields of [{}, { permission: "nonsense" }, { ttl_seconds: -1 }])
    expect(await ask("production", fields)).toEqual(await ask("missing", fields));
  expect(await ask("production", {})).toEqual([403, { error: "trust_rule_denied" }]);
});

test("a made-up run token never reaches a workspace that does not exist", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec(production);
  const reached: string[] = [];
  const env = {
    ...directory(db, null as unknown as AuditSinkDO),
    WORKSPACES: {
      getByName(name: string) {
        reached.push(name);
        return { executor: async () => null };
      },
    },
  } as unknown as Env;
  const token = (ws: string) => `tfc_exec_${ws}.run-${"a".repeat(16)}.${"0".repeat(64)}`;
  expect(await authorizeExecutor(env, token("ws-made-up"))).toBeNull();
  expect(reached).toEqual([]);
  expect(await authorizeExecutor(env, token("ws-real"))).toBeNull();
  expect(reached).toEqual(["workspace:ws-real"]);
});

test("addresses in one IPv6 network share a limit", () => {
  expect(network("2001:db8:1:2::1")).toBe(network("2001:db8:1:2:ffff:1:2:3"));
  expect(network("2001:db8::1")).toBe(network("2001:db8:0:0:9::"));
  expect(network("2001:db8:1:2::1")).not.toBe(network("2001:db8:1:3::1"));
  expect(network("192.0.2.1")).not.toBe(network("192.0.2.2"));
});

test("no site can frame the dashboard, and a list accepts at most 50 different tag filters", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec("INSERT INTO users(id,email,subject) VALUES('u','owner@example.test','owner')");
  const env = {
    ...directory(db, null as unknown as AuditSinkDO),
    OWNER_EMAIL: "owner@example.test",
    ASSETS: { fetch: async () => new Response("<title>Terroir</title>") },
  } as unknown as Env;
  const token = await newToken(env.DB.withSession(), "user", "u", null, null);
  await token.insert.run();
  const get = (path: string) => {
    const headers = { Authorization: "Bearer " + token.token };
    const request = new Request(origin + path, { headers });
    return worker.fetch(request as never, env, {} as ExecutionContext) as Promise<Response>;
  };
  const page = await get("/workspaces");
  expect(await page.text()).toContain("Terroir");
  expect(page.headers.get("X-Frame-Options")).toBe("DENY");
  expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

  const list = async (keys: string[]) => {
    const query = new URLSearchParams({ "search[exclude-tags]": keys.join(",") });
    return (await get("/api/v2/organizations/acme/workspaces?" + query)).status;
  };
  const keys = Array.from({ length: 51 }, (_, i) => "t" + i);
  expect(await list(keys)).toBe(422);
  expect(await list(keys.slice(1))).toBe(200);
  expect(await list(Array(500).fill("same"))).toBe(200);
});

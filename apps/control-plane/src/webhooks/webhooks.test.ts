import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { actorState } from "../actor.fixture";
import { audit, AuditSinkDO, readRunEvents } from "../events";
import { registerAgents } from "../identity/agents";
import { removeMember } from "../identity/lifecycle";
import type { Env, Principal } from "../platform";
import { teamApi } from "../team-api.fixture";
import { eventsRequest } from "../mcp/events.fixture";
import { AgentWebhooksDO, lifetimeMs } from "./actor";
import { publicHost, webhookHost } from "./address";
import { post, sign } from "./post";

let receive: (url: string, init: RequestInit) => Response | Promise<Response>;
vi.mock("./fetch", () => ({
  send: async (url: string, init: RequestInit) => receive(url, init),
}));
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
  vi.stubGlobal("Cloudflare", { compatibilityFlags: { global_fetch_strictly_public: true } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("no spelling of an internal address can be a webhook host", () => {
  for (const host of [
    "localhost",
    "db",
    "printer.local",
    "vault.internal",
    "metadata.google.internal",
    "10.in-addr.arpa",
    "nas.home.arpa",
    "router.lan",
    "intranet.corp",
    "[::1]",
    "[::ffff:10.0.0.1]",
    "[fd00::1]",
    "\uff11\uff10.0.0.1",
    "example.com.",
    "example.com:8443",
    "example.com/path",
    "user@example.com",
    "example.com#x",
    "exa mple.com",
    "",
  ])
    expect(publicHost(host), host).toBeNull();
  const part = (n: number, base: number) =>
    base === 16 ? "0x" + n.toString(16) : base === 8 ? "0" + n.toString(8) : String(n);
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 0xffffffff }),
      fc.integer({ min: 0, max: 3 }),
      fc.array(fc.constantFrom(8, 10, 16), { minLength: 4, maxLength: 4 }),
      (ip, dots, bases) => {
        // The last part of an IPv4 address holds all bytes that are left.
        const parts = Array.from({ length: dots }, (_, i) => (ip >>> (24 - 8 * i)) & 255);
        parts.push(ip % 2 ** (32 - 8 * dots));
        const text = parts.map((n, i) => part(n, bases[i]!)).join(".");
        expect(publicHost(text), text).toBeNull();
      },
    ),
  );
  expect(publicHost("HOOKS.Example.com")).toBe("hooks.example.com");
  expect(publicHost("b\u00fccher.example.org")).toBe("xn--bcher-kva.example.org");
  expect(webhookHost("https://hooks.example.com:443/a?b=c")).toBe("hooks.example.com");
  for (const url of [
    "http://hooks.example.com/",
    "https://hooks.example.com:8443/",
    "https://hooks.example.com@10.0.0.1/",
    "https://user@hooks.example.com/",
    "https://10.0.0.1/",
    "ftp://hooks.example.com/",
    "hooks.example.com",
  ])
    expect(webhookHost(url), url).toBeNull();
});

const alex: Principal = { kind: "agent", id: "alex", name: "alex", owner: false, agent: "Helper" };
const sam: Principal = { ...alex, id: "sam", name: "sam" };
const kim: Principal = { ...alex, id: "kim", name: "kim" };
const pat: Principal = { ...alex, id: "pat", name: "pat" };
const secret = (n: number) => "whsec_" + Buffer.alloc(32, n).toString("base64");
const address = "https://hooks.example.org/agent?key=address-key";
type Post = { url: string; headers: Headers; id: string; redirect: string; body: Body };
type Body = { type?: string; data?: { run: string }; error?: { code: number }; challenge?: string };

// All of them let agents view "own", but not "prod".
async function setup(filter = {}) {
  const access = { access: "write" };
  const api = teamApi(registerAgents, { deployers: { own: access, prod: access } });
  const { db, env, call } = api;
  env.APP_ORIGIN = "https://tf.example.org";
  for (const user of ["alex", "sam", "kim", "pat"])
    db.exec(`INSERT INTO users(id,email,subject) VALUES('${user}','${user}@example.test','${user}-sub');
      INSERT INTO team_memberships VALUES('deployers','${user}');
      INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('${user}','ws-own','view')`);
  db.exec(`UPDATE organization_settings SET agents_enabled=1;
    INSERT INTO agent_webhook_hosts VALUES('hooks.example.org')`);
  const sink = new AuditSinkDO(actorState(new DatabaseSync(":memory:")).ctx, env);
  const { ctx, alarm, settled } = actorState(new DatabaseSync(":memory:"));
  let hooks = new AgentWebhooksDO(ctx, env);
  const restart = () => (hooks = new AgentWebhooksDO(ctx, env));
  Object.assign(env, {
    AUDIT: { getByName: () => sink },
    AGENT_WEBHOOKS: { getByName: () => hooks },
    ORG_HUB: { getByName: () => ({ notify: () => hooks.wake() }) },
  });
  const step = async () => {
    const due = (alarm() ?? Infinity) <= Date.now();
    if (due) await hooks.alarm();
    return due;
  };
  // Everything that has to happen without waiting.
  const work = async () => {
    for (let i = 0; i < 100 && (await step()); i++) await settled();
    await settled();
  };
  const tick = async () => {
    await settled();
    // Checks after a change are a second apart.
    vi.advanceTimersByTime(1000);
    await work();
  };
  let runs = 0;
  const person: Principal = { kind: "user", id: "alex", name: "alex", owner: false };
  const fail = async (workspace = "own") => {
    const id = "run-" + ++runs;
    await audit(env, person, "run.errored", id, { workspaceId: "ws-" + workspace });
    return id;
  };
  const record = (changes = {}) => ({
    id: "sub-1",
    principal: "alex",
    name: "run.failed",
    arguments: {},
    url: address,
    secret: secret(1),
    createdAt: Date.now(),
    expiresAt: Date.now() + lifetimeMs,
    ...changes,
  });
  const start = async (after: string | null = null, changes = {}, agent = alex) => {
    const { cursor } = await readRunEvents(env, { type: "run.failed", after, limit: 1 });
    await hooks.add(record(changes), agent, filter, Number(after ?? cursor));
  };
  const renew = (from?: number) => hooks.renew(record(), from);
  // An assertion in here would look like a receiver that is down.
  const posts: Post[] = [];
  let confirmed = 0;
  let answer: (post: Post) => Response | Promise<Response> = () => new Response();
  receive = (url, init) => {
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body)) as Body;
    if (body.challenge) {
      confirmed++;
      return Response.json({ challenge: body.challenge });
    }
    const post = { url, headers, id: headers.get("webhook-id")!, redirect: init.redirect!, body };
    posts.push(post);
    return answer(post);
  };
  // Adds a webhook as an agent does. Returns what went wrong.
  type Subscribe = { url?: string; key?: number; agent?: Principal; [param: string]: unknown };
  const subscribe = async ({ url = address, key = 1, agent = alex, ...params }: Subscribe = {}) => {
    const delivery = { mode: "webhook", url, secret: secret(key) };
    const request = { name: "run.failed", delivery, cursor: null, ...params };
    const signedIn = { ...agent, scope: "access:" + (Date.now() / 1000 + 3600) };
    const options = { offersWebhooks: true };
    const response = await eventsRequest(env, signedIn, "events/subscribe", request, options);
    const { error } = (await response.json()) as { error?: { message: string } };
    return error?.message;
  };
  const respond = (next: typeof answer) => (answer = next);
  const list = () => hooks.list("alex");
  const now = { hooks: () => hooks, confirmed: () => confirmed, alarm };
  const act = { restart, step, work, tick, fail, start, renew, subscribe, respond };
  return { db, env, call, sink, posts, list, ...now, ...act };
}
const heard = (posts: Post[]) => posts.map(({ body }) => body.data?.run ?? body.type);

test("a receiver gets every event once and in order, whatever it answered in between", async () => {
  const answers = {
    ok: () => new Response(null, { status: 204 }),
    broken: () => new Response(null, { status: 500 }),
    missing: () => new Response(null, { status: 404 }),
    moved: () => new Response(null, { status: 307, headers: { Location: "https://10.0.0.1/" } }),
    gone: () => {
      throw new TypeError("Network connection lost");
    },
  };
  const step = fc.oneof(
    { weight: 3, arbitrary: fc.constant("run" as const) },
    {
      weight: 2,
      arbitrary: fc.constantFrom(...(Object.keys(answers) as (keyof typeof answers)[])),
    },
    { weight: 3, arbitrary: fc.constantFrom(1000, 5000, 30_000, 120_000, 300_000) },
    fc.constantFrom("renew" as const, "restart" as const),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 20 }), async (steps) => {
      const { tick, fail, start, renew, restart, posts, respond } = await setup();
      const published: string[] = [];
      const accepted: string[] = [];
      const waits = [0, 5000, 30_000, 120_000, 300_000];
      let failures = 0;
      let failedAt = 0;
      let early = 0;
      const use = (name: keyof typeof answers) =>
        respond(() => {
          // After the last wait nothing is sent until the agent renews.
          if (Date.now() - failedAt < (waits[failures] ?? Infinity)) early++;
          failures++;
          failedAt = Date.now();
          const reply = answers[name]();
          if (reply.ok) {
            failures = 0;
            accepted.push(posts.at(-1)!.body.data!.run);
          }
          return reply;
        });
      let ends = Date.now() + lifetimeMs;
      const renewed = async () => {
        failures = 0;
        expect(await renew()).not.toBeNull();
        ends = Date.now() + lifetimeMs;
      };
      use("ok");
      await fail();
      await start();
      for (const step of steps) {
        if (step === "run") {
          published.push(await fail());
          await fail("prod");
        } else if (step === "renew") await renewed();
        else if (step === "restart") restart();
        else if (typeof step === "string") use(step);
        else {
          if (Date.now() + step >= ends) await renewed();
          vi.advanceTimersByTime(step);
        }
        await tick();
        expect(accepted).toEqual(published.slice(0, accepted.length));
      }
      use("missing");
      published.push(await fail());
      await renewed();
      for (const wait of [...waits.slice(1), 300_000, 300_000]) {
        await tick();
        vi.advanceTimersByTime(wait);
      }
      await tick();
      expect(failures).toBe(5);
      use("ok");
      await renewed();
      await tick();
      expect(accepted).toEqual(published);
      expect(early).toBe(0);
      for (const { url, redirect } of posts) expect([url, redirect]).toEqual([address, "manual"]);
      // A repeated message has the same ID, so a receiver can leave it out.
      const ids = new Map(posts.map(({ id, body }) => [id, JSON.stringify(body)]));
      expect(ids.size).toBe(published.length);
    }),
    { numRuns: 15 },
  );
}, 20_000);

test("a webhook ends as soon as its agent loses access, and only then says goodbye", async () => {
  const forbidden = [{ type: "terminated", error: { code: -32024 } }];
  const notFound = [{ type: "terminated", error: { code: -32023 } }];
  type Setup = Awaited<ReturnType<typeof setup>>;
  const remove = ({ call }: Setup, user: string) =>
    call("browser:" + user, "DELETE", "/api/internal/agents/webhooks/sub-1");
  const cases: [string, (s: Setup) => unknown, object[]][] = [
    ["host", ({ db }) => db.exec("DELETE FROM agent_webhook_hosts"), []],
    ["expired", () => vi.advanceTimersByTime(lifetimeMs), []],
    [
      "organization",
      ({ db }) => db.exec("UPDATE organization_settings SET agents_enabled=0"),
      forbidden,
    ],
    ["blocked", ({ db }) => db.exec("INSERT INTO agent_access VALUES('alex',0,1)"), forbidden],
    ["rule", ({ db }) => db.exec("DELETE FROM agent_rules"), notFound],
    [
      "rule, after the events were read",
      ({ db, sink }) => {
        const read = sink.runEvents.bind(sink);
        sink.runEvents = (query) => {
          const page = read(query);
          if (page.events.length) db.exec("DELETE FROM agent_rules");
          return page;
        };
      },
      notFound,
    ],
    ["team", ({ db }) => db.exec("DELETE FROM team_memberships"), notFound],
    [
      "member",
      ({ db }) => {
        for (const sql of removeMember) db.prepare(sql).run("alex");
      },
      forbidden,
    ],
    ["page", async (s) => expect((await remove(s, "alex")).status).toBe(204), forbidden],
  ];
  for (const [name, change, goodbye] of cases) {
    const s = await setup({ workspaceId: "ws-own" });
    await s.start();
    expect((await remove(s, "admin-user")).status).toBe(404);
    await s.fail();
    await s.tick();
    expect(s.posts.splice(0), name).toHaveLength(1);
    await change(s);
    await s.fail();
    await s.tick();
    expect(s.posts, name).toMatchObject(goodbye.map((body) => ({ body })));
    expect(s.posts, name).toHaveLength(goodbye.length);
    expect(JSON.stringify(s.posts.map(({ body }) => body))).not.toContain("own");
    expect(s.list(), name).toEqual([]);
    expect(await s.renew(), name).toBeNull();
    vi.advanceTimersByTime(60_000);
    await s.tick();
    expect(s.alarm(), name).toBeNull();
  }
});

test("a webhook for all workspaces ends when its agent may not see any", async () => {
  const { db, fail, start, tick, posts, list, subscribe } = await setup();
  await start();
  db.exec("DELETE FROM agent_rules");
  await fail();
  await tick();
  expect(heard(posts)).toEqual(["terminated"]);
  expect(list()).toEqual([]);
  expect(await subscribe()).toMatch(/may not see any workspace/);
});

test("a webhook waits while the access of its person only needs a new sign-in", async () => {
  const { db, fail, start, tick, posts } = await setup();
  db.exec(`DELETE FROM team_memberships; UPDATE teams SET groups_json='["ops"]';
    UPDATE users SET groups_json='["ops"]',groups_expiry=unixepoch()+60`);
  await start();
  const first = await fail();
  await tick();
  db.exec("UPDATE users SET groups_expiry=0");
  const missed = await fail();
  await tick();
  expect(heard(posts)).toEqual([first]);
  db.exec("UPDATE users SET groups_expiry=unixepoch()+60");
  vi.advanceTimersByTime(60_000);
  await tick();
  expect(heard(posts)).toEqual([first, missed]);
});

test("a webhook for a workspace ends even if another one needs a new sign-in", async () => {
  const { db, start, tick, posts, list } = await setup({ workspaceId: "ws-own" });
  db.exec(`DELETE FROM team_memberships; UPDATE teams SET groups_json='["ops"]';
    UPDATE users SET groups_json='["ops"]',groups_expiry=unixepoch()+60;
    INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')`);
  await start();
  await tick();
  db.exec("UPDATE users SET groups_expiry=0; DELETE FROM agent_rules WHERE workspace_id='ws-own'");
  vi.advanceTimersByTime(60_000);
  await tick();
  expect(heard(posts)).toEqual(["terminated"]);
  expect(list()).toEqual([]);
});

test("slow receivers do not hold up the webhooks of other people", async () => {
  const { restart, fail, start, step, tick, posts, respond } = await setup();
  let waiting: (() => void)[] = [];
  const url = "https://hooks.example.org/slow";
  const slow = (post: Post) =>
    post.url === url
      ? new Promise<Response>((resolve) => waiting.push(() => resolve(new Response())))
      : new Response();
  respond(slow);
  const work = async () => {
    for (let i = 0; i < 30; i++) {
      await step();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  // Publishes an event and returns the requests that it causes.
  const next = async () => {
    const before = posts.length;
    await fail();
    vi.advanceTimersByTime(1000);
    await work();
    const sent = posts.slice(before).map(({ id }) => id.split("_")[1]);
    return sent.toSorted().join("");
  };
  const finish = () => {
    for (const done of waiting) done();
    waiting = [];
  };
  await start(null, { id: "a", url });
  expect(await next()).toBe("a");
  // The same webhook never gets two events at once.
  expect(await next()).toBe("");
  for (const id of ["b", "c", "d"]) await start(null, { id, url });
  await start(null, { id: "p", principal: "pat" }, pat);
  expect(await next()).toBe("bp");
  expect(await next()).toBe("p");
  // Three people with two slow receivers each would need six requests.
  for (const id of ["t", "u"]) await start(null, { id, principal: "sam", url }, sam);
  for (const id of ["k", "l"]) await start(null, { id, principal: "kim", url }, kim);
  await next();
  expect(waiting).toHaveLength(5);
  while (waiting.length) {
    vi.advanceTimersByTime(2000);
    finish();
    await work();
  }
  // From now on they do not get all places, also after a restart.
  restart();
  expect(await next()).toMatch(/^[a-l]{1,3}p[tu]{0,2}$/);
  expect(waiting).toHaveLength(3);
  expect(await next()).toBe("p");
  // Once they are fast again, they do.
  respond(() => new Response());
  finish();
  await tick();
  respond(slow);
  await next();
  expect(waiting).toHaveLength(5);
  respond(() => new Response());
  finish();
  await tick();
  const count = (id: string) => posts.filter((post) => post.id.startsWith(`msg_${id}_`)).length;
  expect(["a", "b", "c", "d", "p", "t", "u", "k", "l"].map(count)).toEqual([
    8, 6, 6, 6, 6, 4, 4, 4, 4,
  ]);
});

test("many changes at once cause few checks", async () => {
  const { sink, fail, start, work, tick, posts } = await setup();
  await start();
  await tick();
  const reads = vi.spyOn(sink, "runEvents");
  const expected = [];
  for (let i = 0; i < 20; i++) {
    expected.push(await fail());
    await work();
  }
  expect(reads.mock.calls.length).toBeLessThan(3);
  await tick();
  expect(heard(posts)).toEqual(expected);
});

test("every change is noticed at once, or a second after the one before", async () => {
  const { sink, hooks, start, fail, work, tick, posts } = await setup();
  await start();
  const expected: string[] = [];
  const next = async (wait: typeof work) => {
    expected.push(await fail());
    await wait();
    expect(heard(posts)).toEqual(expected);
  };
  await tick();
  vi.advanceTimersByTime(5000);
  await next(work);
  // Two changes before the first of them is noticed, and one right after.
  vi.advanceTimersByTime(5000);
  await hooks().wake();
  await hooks().wake();
  await work();
  await next(tick);
  // Between the read and the end of a check.
  vi.advanceTimersByTime(5000);
  const read = sink.runEvents.bind(sink);
  vi.spyOn(sink, "runEvents").mockImplementationOnce((query) => {
    const page = read(query);
    void fail().then((id) => expected.push(id));
    return page;
  });
  await hooks().wake();
  await work();
  await tick();
  expect(heard(posts)).toEqual(expected);
});

test("a check that failed or never ended is repeated, and nothing is sent without a record", async () => {
  for (const [name, broken] of [
    ["runEvents", () => Promise.reject(new Error("Down"))],
    ["runEvents", () => new Promise(() => {})],
    ["recordRepeated", () => Promise.reject(new Error("Down"))],
    ["recordRepeated", () => new Promise(() => {})],
  ] as const) {
    const { sink, start, fail, step, tick, posts } = await setup();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await start();
    await tick();
    const event = await fail();
    vi.advanceTimersByTime(1000);
    vi.spyOn(sink, name).mockImplementationOnce(broken as never);
    await step();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(posts).toEqual([]);
    vi.advanceTimersByTime(60_000);
    await tick();
    expect(heard(posts), name).toEqual([event]);
  }
});

test("a renewal ends a pause at once and tells how sending went", async () => {
  const { start, renew, fail, work, tick, posts, list, respond } = await setup();
  await start();
  await fail();
  respond(() => new Response(null, { status: 500 }));
  for (let i = 0; i < 5; i++) {
    await tick();
    vi.advanceTimersByTime(300_000);
  }
  await tick();
  expect(list()).toMatchObject([{ state: "paused", error: "500" }]);
  expect(posts).toHaveLength(5);
  respond(() => new Response());
  const { deliveryStatus } = (await renew())!;
  expect(deliveryStatus).toMatchObject({ active: false, lastError: "http_5xx" });
  await work();
  expect(posts).toHaveLength(6);
  expect((await renew())!.deliveryStatus).toMatchObject({ active: true, lastError: null });
});

test("what an agent does during a request is not undone when it ends", async () => {
  const { hooks, sink, start, renew, fail, step, tick, posts, list, respond } = await setup();
  const during = (act: () => Promise<unknown>, status: number) =>
    respond(async () => {
      respond(() => new Response());
      vi.advanceTimersByTime(1);
      await act();
      return new Response(null, { status });
    });
  const first = await fail();
  await start();
  const second = await fail();
  // Without a wait, because the renewal is newer than the failure.
  during(() => renew(), 500);
  await tick();
  expect(heard(posts.splice(0))).toEqual([second, second]);
  // The agent wants to hear the first event too.
  const third = await fail();
  during(() => renew(0), 200);
  await tick();
  expect(heard(posts.splice(0))).toEqual([third, first, second, third]);
  // Another process of the agent does, too.
  await start("0");
  await tick();
  expect(heard(posts.splice(0))).toEqual([first, second, third]);

  // It ends the webhook and adds it again.
  const again = async () => {
    await hooks().cancel("sub-1", "alex");
    vi.advanceTimersByTime(1);
    await start();
  };
  const record = sink.recordRepeated.bind(sink);
  const recording = vi.spyOn(sink, "recordRepeated");
  // While the next event is recorded, or an older request to end it.
  for (const act of [fail, () => hooks().remove("sub-1", "alex")]) {
    recording.mockImplementationOnce(async (event) => {
      record(event);
      await again();
    });
    await act();
    await tick();
    expect(posts).toEqual([]);
    expect(list()).toHaveLength(1);
  }
  // While an event is on its way. The next one still waits for that request.
  let accept!: () => void;
  respond(() => new Promise((resolve) => (accept = () => resolve(new Response()))));
  const fourth = await fail();
  vi.advanceTimersByTime(1000);
  await step();
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  await again();
  const fifth = await fail();
  vi.advanceTimersByTime(1000);
  await step();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(heard(posts)).toEqual([fourth]);
  respond(() => new Response());
  accept();
  await tick();
  expect(heard(posts)).toEqual([fourth, fifth]);
});

test("a webhook works even if the request that added it never got an answer", async () => {
  for (const restarted of [false, true]) {
    const { sink, alarm, start, restart, fail, tick, posts } = await setup();
    vi.spyOn(sink, "recordRepeated").mockImplementationOnce(() => new Promise(() => {}));
    void start();
    await vi.waitFor(() => expect(alarm()).not.toBeNull());
    if (restarted) restart();
    const event = await fail();
    await tick();
    expect(heard(posts)).toEqual([event]);
  }
});

test("a webhook that could not be recorded is not added", async () => {
  const { sink, start, fail, tick, posts, list } = await setup();
  vi.spyOn(sink, "recordRepeated").mockRejectedValueOnce(new Error("Down"));
  await expect(start()).rejects.toThrow("Down");
  await fail();
  await tick();
  expect(list()).toEqual([]);
  expect(posts).toEqual([]);
});

test("an agent can renew a webhook until it has ended", async () => {
  const { sink, start, renew, fail, tick, posts, list } = await setup();
  await start();
  vi.advanceTimersByTime(lifetimeMs);
  expect(list()).toEqual([]);
  const record = sink.recordRepeated.bind(sink);
  vi.spyOn(sink, "recordRepeated").mockImplementationOnce(async (event) => {
    record(event);
    expect(await renew()).not.toBeNull();
  });
  await tick();
  const event = await fail();
  await tick();
  expect(heard(posts)).toEqual([event]);
});

test("a receiver can refuse an event for good, and the next ones still arrive", async () => {
  for (const status of [410, 413]) {
    const { fail, start, tick, posts, list, respond } = await setup();
    await start();
    respond(() => new Response(null, { status }));
    const refused = await fail();
    await tick();
    expect(list()).toMatchObject([{ state: "active", error: String(status), deliveredAt: null }]);
    respond(() => new Response());
    const next = await fail();
    await tick();
    expect(heard(posts)).toEqual([refused, next]);
    expect(list()).toMatchObject([{ error: null, deliveredAt: expect.any(String) }]);
  }
});

test("a changed secret and the one before it both sign for five minutes", async () => {
  const { fail, tick, posts, list, subscribe } = await setup();
  // Which of three secrets signed the next event.
  const signers = async () => {
    await fail();
    await tick();
    const { id, headers, body } = posts.at(-1)!;
    const at = Number(headers.get("webhook-timestamp"));
    const text = JSON.stringify(body);
    const all = await Promise.all([1, 2, 3].map((key) => sign(secret(key), id, at, text)));
    const signatures = headers.get("webhook-signature")!.split(" ");
    return all.flatMap((signature, i) => (signatures.includes(signature) ? i + 1 : []));
  };
  // Two processes of an agent add the same webhook at once.
  const adding = [subscribe({ key: 1 }), subscribe({ key: 2 })];
  expect(await Promise.all(adding)).toEqual([undefined, undefined]);
  expect(list()).toHaveLength(1);
  expect(await signers()).toEqual([1, 2]);
  vi.advanceTimersByTime(300_000);
  const [last, ...others] = await signers();
  expect(others).toEqual([]);
  expect(await subscribe({ key: 3 })).toBeUndefined();
  vi.advanceTimersByTime(290_000);
  expect(await signers()).toEqual([last, 3]);
  vi.advanceTimersByTime(10_000);
  expect(await signers()).toEqual([3]);
});

test("a webhook stays with its workspace when another one takes the name", async () => {
  const { db, fail, tick, posts, list, subscribe } = await setup();
  const own = { arguments: { workspace: "own" } };
  expect(await subscribe(own)).toBeUndefined();
  db.exec(`UPDATE workspaces SET name='old' WHERE id='ws-own';
    UPDATE workspaces SET name='own' WHERE id='ws-prod'`);
  const event = await fail();
  await fail("prod");
  await tick();
  expect(heard(posts)).toEqual([event]);
  expect(await subscribe(own)).toMatch(/^Workspace not found/);
  expect(list()).toEqual([]);
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')");
  expect(await subscribe(own)).toBeUndefined();
  expect(list()).toMatchObject([{ workspaceId: "ws-prod" }]);
});

test("a new webhook can leave out what is older than its agent wants", async () => {
  const { sink, fail, tick, posts, subscribe } = await setup();
  await fail();
  vi.advanceTimersByTime(8 * 86400_000);
  // Archiving needs R2. Stop there, after old events were removed.
  await sink.alarm().catch(() => {});
  await fail();
  vi.advanceTimersByTime(3_600_000);
  const recent = await fail();
  expect(await subscribe({ cursor: "0", maxAgeMs: 600_000 })).toBeUndefined();
  await tick();
  expect(heard(posts)).toEqual([recent]);
});

test("a person's agents can only add so many webhooks, and reach no one else's", async () => {
  const { hooks, list, subscribe, confirmed } = await setup();
  const add = (i: number, agent = alex) => subscribe({ url: address + i, agent });
  for (let i = 0; i < 20; i++) expect(await add(i)).toBeUndefined();
  for (let i = 20; i < 30; i++) expect(await add(i)).toMatch(/too many webhooks/);
  // From here on, nothing asks the receiver to confirm.
  expect(await add(30)).toMatch(/Too many requests/);
  expect(confirmed()).toBe(30);
  expect(await add(0, sam)).toBeUndefined();
  vi.advanceTimersByTime(60_000);
  expect(await add(0)).toBeUndefined();
  expect(list()).toHaveLength(20);

  const [{ id }] = list();
  const lease = { secret: secret(9), createdAt: Date.now(), expiresAt: Date.now() + lifetimeMs };
  const stolen = { id, principal: "sam", name: "run.failed", arguments: {}, url: address };
  expect(await hooks().load(id, "sam")).toBeNull();
  expect(await hooks().renew({ ...stolen, ...lease })).toBeNull();
  expect(await hooks().cancel(id, "sam")).toBe(false);
  expect(await hooks().load(id, "alex")).toMatchObject({ secret: secret(1) });
});

test("only an admin changes the list of hosts, and removing one ends its webhooks", async () => {
  const s = await setup();
  const { call, hooks, start, fail, tick, posts, list, subscribe, confirmed } = s;
  const path = "/api/internal/agents/webhook-hosts";
  const host = path + "/hooks.example.org";
  const status = async (user: string, method: string, to: string) =>
    (await call("browser:" + user, method, to)).status;
  await start();
  for (const [method, to] of [
    ["GET", path],
    ["PUT", path + "/other.example.org"],
    ["DELETE", host],
  ])
    expect(await status("alex", method, to), method).toBe(403);
  for (const name of ["10.0.0.1", "vault.internal", "tf.example.org"])
    expect(await status("admin-user", "PUT", path + "/" + name), name).toBe(422);
  const listed = (await call("browser:admin-user", "GET", path)).data;
  expect(listed).toEqual({ hosts: ["hooks.example.org"] });
  expect(list()).toHaveLength(1);
  // Also if the host is back before the next check.
  expect(await status("admin-user", "DELETE", path + "/HOOKS.example.org")).toBe(204);
  expect(await status("admin-user", "PUT", path + "/other.example.org")).toBe(204);
  expect(await subscribe()).toMatch(/An admin can allow its host/);
  expect(confirmed()).toBe(0);
  expect(await status("admin-user", "PUT", host)).toBe(204);
  await fail();
  await tick();
  expect(list()).toEqual([]);
  expect(posts).toEqual([]);
  // The next check ends them if this did not.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(hooks(), "endHost").mockRejectedValueOnce(new Error("Down"));
  await start();
  expect(await status("admin-user", "DELETE", host)).toBe(204);
  vi.advanceTimersByTime(60_000);
  await tick();
  expect(list()).toEqual([]);
});

test("a receiver hears that events are gone, and then gets the ones that are left", async () => {
  const { sink, call, fail, start, tick, posts } = await setup();
  await fail();
  await fail();
  vi.advanceTimersByTime(8 * 86400_000);
  const left = await fail();
  // Archiving needs R2. Stop there, after old events were removed.
  await sink.alarm().catch(() => {});
  const remove = () => call("browser:alex", "DELETE", "/api/internal/agents/webhooks/sub-1");
  // A receiver would leave out a second message with the ID of the first.
  for (let i = 0; i < 2; i++) {
    await start("1");
    await tick();
    await remove();
    await tick();
  }
  const once = ["gap", left, "terminated"];
  expect(heard(posts)).toEqual([...once, ...once]);
  const ids = posts.map(({ id }) => id);
  expect([ids[0] === ids[3], ids[1] === ids[4], ids[2] === ids[5]]).toEqual([false, true, false]);
});

test("nothing is sent to a host that is not listed, or without the protection of Cloudflare", async () => {
  const { env, db, posts } = await setup();
  const call = (url: string) => post(env, url, {}, "{}");
  const refused = { error: "connection_refused" };
  for (const url of [
    "https://other.example.org/",
    "https://hooks.example.org:8443/",
    "http://hooks.example.org/",
    "https://hooks.example.org.evil.example.net/",
  ])
    expect(await call(url), url).toEqual(refused);
  // Even if a row like this got into the database by hand.
  db.exec("INSERT INTO agent_webhook_hosts VALUES('10.0.0.1'),('localhost'),('tf.example.org')");
  for (const host of ["10.0.0.1", "localhost", "tf.example.org"])
    expect(await call(`https://${host}/`), host).toEqual(refused);
  vi.stubGlobal("Cloudflare", { compatibilityFlags: {} });
  await expect(call("https://hooks.example.org/")).rejects.toThrow("strictly_public");
  expect(posts).toEqual([]);
});

test("a request to a receiver ends after five seconds", async () => {
  const { env, start, fail, tick, list } = await setup();
  const limits: (number | undefined)[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return AbortSignal.abort(new DOMException("Too slow", "TimeoutError"));
  });
  receive = async (_, { signal }) => {
    signal!.throwIfAborted();
    return new Response();
  };
  expect(await post(env, address, {}, "{}")).toEqual({ error: "timeout" });
  await start();
  await fail();
  await tick();
  expect(list()).toMatchObject([{ state: "retrying", error: "timeout" }]);
  expect(new Set(limits)).toEqual(new Set([5000]));
  // Cloudflare answers with 530 if a name leads to a private address.
  receive = () => new Response("error code: 1016", { status: 530 });
  expect(await post(env, address, {}, "{}")).toEqual({ error: "connection_refused" });
});

test("an answer without an end does not hold up anything", async () => {
  const { env } = await setup();
  const canceled = vi.fn();
  const pull = (stream: ReadableStreamDefaultController) =>
    stream.enqueue(new TextEncoder().encode("x".repeat(1000)));
  receive = () => new Response(new ReadableStream({ pull, cancel: canceled }));
  expect(await post(env, address, {}, "{}")).toEqual({ status: 200, body: "x".repeat(4096) });
  expect(canceled).toHaveBeenCalledTimes(1);
});

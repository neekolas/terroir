import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { actorState } from "../actor.fixture";
import { agentActivity, audit, AuditSinkDO, OrgHubDO } from "../events";
import { registerAgents } from "../identity/agents";
import type { Principal } from "../platform";
import { teamApi } from "../team-api.fixture";
import { eventsRequest } from "./events.fixture";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: unknown,
    ) {}
  },
}));

const later = Object.assign;
class Socket extends EventTarget {
  peer!: Socket;
  tags: string[] = [];
  attachment: unknown;
  open = true;
  accept() {}
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(data: string) {
    queueMicrotask(() => this.peer.dispatchEvent(later(new Event("message"), { data })));
  }
  close(code = 1005) {
    if (!this.open) return;
    this.open = this.peer.open = false;
    queueMicrotask(() => this.peer.dispatchEvent(later(new Event("close"), { code })));
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  const Plain = Response;
  vi.stubGlobal(
    "Response",
    class extends Plain {
      webSocket: WebSocket | null;
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        // Node refuses the status of an upgrade.
        super(body, init?.status === 101 ? {} : init);
        this.webSocket = init?.webSocket ?? null;
      }
    },
  );
  vi.stubGlobal(
    "WebSocketPair",
    class {
      constructor() {
        const pair = [new Socket(), new Socket()] as const;
        pair[0].peer = pair[1];
        pair[1].peer = pair[0];
        return pair;
      }
    },
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Message = {
  method?: string;
  result?: { events: { eventId: string }[]; cursor: string; hasMore: boolean; truncated: boolean };
  error?: { message: string };
  params: { eventId?: string; cursor?: string; truncated?: true; error?: { message: string } };
};
const signedIn = (seconds: number) => "access:" + (Math.floor(Date.now() / 1000) + seconds);

// Alex lets agents view "own", but not "prod". The hub and the audit actor are
// the real ones.
async function setup() {
  const access = { access: "write" };
  const { db, env } = teamApi(registerAgents, { deployers: { own: access, prod: access } });
  db.exec(`INSERT INTO users(id,email,subject) VALUES('alex','alex@example.test','alex-sub');
    INSERT INTO team_memberships VALUES('deployers','alex');
    UPDATE organization_settings SET agents_enabled=1;
    INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-own','view')`);
  const sink = new AuditSinkDO(actorState(new DatabaseSync(":memory:")).ctx, env);
  const sockets: Socket[] = [];
  const { ctx } = actorState(new DatabaseSync(":memory:"));
  Object.assign(ctx, {
    acceptWebSocket: (socket: Socket, tags: string[]) => sockets.push(later(socket, { tags })),
    getWebSockets: (tag?: string) =>
      sockets.filter(({ open, tags }) => open && (!tag || tags.includes(tag))),
  });
  const hub = new OrgHubDO(ctx, env);
  const lost = { signals: false };
  Object.assign(env, {
    AUDIT: { getByName: () => sink },
    AGENT_WEBHOOKS: { getByName: () => ({ wake: async () => {} }) },
    ORG_HUB: {
      getByName: () => ({
        fetch: (url: string, init: RequestInit) => hub.fetch(new Request(url, init)),
        notify: async (run: boolean) => void (lost.signals || (await hub.notify(run))),
      }),
    },
  });
  const read = sink.runEvents.bind(sink);
  const reads = vi.spyOn(sink, "runEvents");
  const person: Principal = { kind: "user", id: "alex", name: "Alex", owner: false };
  const agent: Principal = {
    ...person,
    kind: "agent",
    agent: "Helper",
    scope: signedIn(7 * 86400),
  };
  let runs = 0;
  const fail = async (workspace = "own", planOnly = false) => {
    const id = "run-" + ++runs;
    await audit(env, person, "run.errored", id, { workspaceId: "ws-" + workspace, planOnly });
    return id;
  };
  const other = () => audit(env, person, "workspace.updated", "ws-own");
  const week = async () => {
    await wait(8 * 86400_000);
    agent.scope = signedIn(86400);
    // Archiving needs R2. Stop there, after old events were removed.
    await sink.alarm().catch(() => {});
  };

  async function send(method: "events/poll" | "events/stream", params: object) {
    const gone = new AbortController();
    const options = { signal: gone.signal };
    const request = { name: "run.failed", ...params };
    const response = await eventsRequest(env, agent, method, request, options);
    const messages: Message[] = [];
    const stream = { messages, ended: false, leave: () => gone.abort() };
    void (async () => {
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(chunk, { stream: true });
        const parts = text.split("\n\n");
        text = parts.pop()!;
        for (const part of parts) {
          const data = part.split("\n").find((line) => line.startsWith("data: {"));
          if (data) messages.push(JSON.parse(data.slice(6)));
        }
      }
      if (text.startsWith("{")) messages.push(JSON.parse(text));
    })()
      .catch(() => {})
      .finally(() => (stream.ended = true));
    await vi.advanceTimersByTimeAsync(5);
    return stream;
  }
  async function follow(workspace?: string, cursor: string | null = null) {
    const stream = await send("events/stream", { arguments: { workspace }, cursor });
    const { messages } = stream;
    return later(stream, {
      heard: () => messages.flatMap(({ params }) => params?.eventId?.slice(11) ?? []),
      cursor: () => messages.findLast(({ params }) => params?.cursor)!.params.cursor!,
      error: () =>
        messages.map(({ params, error }) => (params?.error ?? error)?.message).findLast(Boolean),
    });
  }
  async function poll(cursor: string | null, maxEvents?: number, filter: object = {}) {
    const { messages } = await send("events/poll", {
      arguments: filter,
      cursor,
      maxEvents,
    });
    const [{ result, error }] = messages;
    const heard = result?.events.map(({ eventId }) => eventId.slice(11));
    return { ...result!, heard, error: error?.message };
  }
  const calls = async () => (await agentActivity(env, "alex")).calls;
  const connected = () => sockets.filter(({ open }) => open).length;
  const act = { fail, other, week, follow, poll, calls, connected };
  return { db, agent, sink, sockets, lost, read, reads, ...act };
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test("an agent cannot tell that something happened in a workspace it may not see", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { maxLength: 12 }),
      fc.integer({ min: 1, max: 4 }),
      async (visible, limit) => {
        const { db, fail, poll } = await setup();
        using _ = db;
        let { cursor } = await poll(null);
        const own = [];
        for (const seen of visible) {
          const id = await fail(seen ? "own" : "prod");
          if (seen) own.push(id);
        }
        // What the pages would be if nothing else had happened.
        for (;;) {
          const page = await poll(cursor, limit);
          expect(page.heard).toEqual(own.splice(0, limit));
          expect(page).toMatchObject({ hasMore: own.length > 0, truncated: false });
          if (!page.hasMore) break;
          cursor = page.cursor;
        }
        expect(own).toEqual([]);
      },
    ),
    { numRuns: 25 },
  );
  const { fail, poll } = await setup();
  const { cursor } = await poll(null);
  for (let i = 0; i < 1000; i++) await fail("prod");
  const id = await fail();
  expect(await poll(cursor, 1)).toMatchObject({ heard: [id], hasMore: false });
});

test("an open connection does not show when a hidden workspace is busy", async () => {
  const { reads, fail, other, follow } = await setup();
  const stream = await follow();
  const cursor = stream.cursor();
  const heartbeats = () => stream.messages.filter(({ method }) => method?.endsWith("heartbeat"));
  for (let i = 0; i < 4; i++) {
    await (i % 2 ? other() : fail("prod"));
    await wait(31_000);
    expect(heartbeats()).toHaveLength(i + 1);
    expect(stream.cursor()).toBe(cursor);
  }
  // It still does not read the hidden events again and again.
  expect(Number(reads.mock.lastCall![0].after)).toBeGreaterThan(Number(cursor));
  const expected = [await fail(), await fail()];
  await wait(1010);
  expect(stream.heard()).toEqual(expected);
  expect(Number(stream.cursor())).toBeGreaterThan(Number(cursor));
});

test("an agent hears that events are gone only if it could have seen them", async () => {
  const { read, reads, fail, week, poll, follow } = await setup();
  const { cursor } = await poll(null);
  await fail("prod");
  await week();
  expect(await poll(cursor)).toMatchObject({ heard: [], truncated: false });
  await fail();
  const late = (await poll(cursor)).cursor;
  await fail("prod");
  await week();
  expect(await poll(cursor)).toMatchObject({ heard: [], truncated: true });
  expect(await poll(late)).toMatchObject({ heard: [], truncated: false });
  const stream = await follow(undefined, cursor);
  await wait(31_000);
  expect(stream.messages.filter(({ params }) => params?.truncated)).toHaveLength(1);
  expect(Number(stream.cursor())).toBeGreaterThanOrEqual(Number(late));
  // Also if it takes several reads until the end.
  reads.mockImplementation((query) => read({ ...query, limit: 1 }));
  const expected = [await fail(), await fail()];
  expect(await poll(cursor)).toMatchObject({ heard: expected, truncated: true });
});

test("an agent hears of a loss after its cursor, of runs that it follows", async () => {
  const { fail, week, poll, follow } = await setup();
  const cursors = [(await poll(null)).cursor];
  const lose = async (planOnly?: boolean) => {
    await fail("own", planOnly);
    cursors.push((await poll(null)).cursor);
  };
  const lost = (filter?: object) =>
    Promise.all(cursors.map(async (cursor) => (await poll(cursor, 100, filter)).truncated));
  await lose();
  await week();
  await lose();
  await lose();
  await lose(true);
  await week();
  expect(await lost()).toEqual([true, true, true, true, false]);
  expect(await lost({ skip_plan_only: true })).toEqual([true, true, true, false, false]);
  // A cursor that this organization never gave out.
  expect(await poll("999")).toMatchObject({ heard: [], truncated: true });
  const stream = await follow(undefined, "999");
  expect(stream.messages.filter(({ params }) => params?.truncated)).toHaveLength(1);
});

test("a hidden workspace and a missing one get the same answer after the same work", async () => {
  const { reads, poll, calls } = await setup();
  const hidden = await poll(null, 1, { workspace: "prod" });
  const missing = await poll(null, 1, { workspace: "missing" });
  expect(hidden.error).toMatch(/^Workspace not found/);
  expect(missing.error).toBe(hidden.error);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(await calls()).toMatchObject([{ outcome: "refused", calls: 2 }]);
});

test("a connection hears at once, and also after a lost signal, a restart or an outage", async () => {
  const { sockets, lost, read, reads, fail, other, follow, calls, connected } = await setup();
  const stream = await follow();
  const expected: string[] = [];
  const next = async (within: number, publish = fail) => {
    expected.push(await publish());
    await wait(within);
    expect(stream.heard()).toEqual(expected);
  };
  await wait(2000);
  await next(10);
  await wait(2000);
  // Nothing wakes it that no agent can follow, and hidden runs reach nobody.
  reads.mockClear();
  await other();
  await wait(2000);
  expect(reads).not.toHaveBeenCalled();
  await fail("prod");
  await next(1010);

  await wait(2000);
  const [id] = await Promise.all([fail(), other(), other()]);
  expected.push(id);
  await wait(10);
  expect(stream.heard()).toEqual(expected);

  lost.signals = true;
  await wait(2000);
  await next(60_010);
  for (const socket of sockets) socket.close(1006);
  await next(5_010);
  expect(connected()).toBe(1);
  lost.signals = false;
  await wait(2000);
  await next(10);

  // Between the read and the answer.
  await wait(2000);
  reads.mockImplementationOnce((query) => {
    const page = read(query);
    void fail().then((id) => expected.push(id));
    return page;
  });
  await next(1010);

  reads.mockImplementation(() => {
    throw new Error("Down");
  });
  expected.push(await fail());
  reads.mockClear();
  await wait(50_000);
  expect(reads.mock.calls.length).toBeLessThan(15);
  reads.mockImplementation(read);
  await wait(5_010);
  expect(stream.heard()).toEqual(expected);

  stream.leave();
  await wait(10);
  expect(connected()).toBe(0);
  const [{ tool, target, outcome, agent }] = await calls();
  expect({ tool, target, outcome, agent }).toEqual({
    tool: "events",
    target: "run.failed",
    outcome: "ok",
    agent: "Helper",
  });
});

test("many events at once reach an agent with few reads", async () => {
  const { reads, fail, follow } = await setup();
  const stream = await follow(undefined, "0");
  await wait(2000);
  reads.mockClear();
  const expected = [];
  for (let i = 0; i < 50; i++) {
    expected.push(await fail());
    await wait(20);
  }
  await wait(1010);
  expect(stream.heard()).toEqual(expected);
  expect(reads.mock.calls.length).toBeLessThan(5);
  // A connection that was away for longer does not wait between the pages.
  for (let i = 0; i < 200; i++) expected.push(await fail());
  const late = await follow(undefined, "0");
  await wait(100);
  expect(late.heard()).toEqual(expected);
});

test("a connection ends with the rights behind it, before anything else is sent", async () => {
  const { db, read, reads, fail, other, follow, poll, connected } = await setup();
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')");
  const all = await follow();
  const own = await follow("own");
  await wait(2000);
  reads.mockImplementation((query) => {
    const page = read(query);
    if (page.events.length)
      db.exec("UPDATE agent_rules SET level='none' WHERE workspace_id='ws-own'");
    return page;
  });
  const missed = await fail();
  await wait(10);
  expect(own.heard()).toEqual([]);
  expect(all.heard()).toEqual([]);
  expect(own.error()).toMatch(/^Workspace not found/);
  expect([all.ended, own.ended]).toEqual([false, true]);
  reads.mockImplementation(read);
  db.exec("UPDATE agent_rules SET level='view'");
  expect((await poll(own.cursor())).heard).toEqual([missed]);

  await wait(2000);
  db.exec("INSERT INTO agent_access(user_id,off) VALUES('alex',1)");
  await other();
  await wait(10);
  expect(all.error()).toMatch(/turned off/);
  expect(all.ended).toBe(true);
  expect(connected()).toBe(0);

  db.exec("DELETE FROM agent_access; DELETE FROM agent_rules");
  expect((await follow()).error()).toMatch(/may not see any workspace/);
});

test("a long answer leaves out what the agent lost access to while it was read", async () => {
  const { db, read, reads, fail, poll } = await setup();
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')");
  const { cursor } = await poll(null);
  await fail("prod");
  const expected = [await fail(), await fail()];
  reads.mockClear();
  // One event for each read instead of 1,000.
  reads.mockImplementation((query) => {
    if (reads.mock.calls.length === 2)
      db.exec("DELETE FROM agent_rules WHERE workspace_id='ws-prod'");
    return read({ ...query, limit: 1 });
  });
  expect((await poll(cursor)).heard).toEqual(expected);
});

test("a connection ends in time for its sign-in and the limits of a request", async () => {
  const { agent, reads, fail, follow, poll } = await setup();
  const hour = await follow();
  await wait(59 * 60_000);
  expect(hour.ended).toBe(false);
  await wait(60_000);
  expect(hour.ended).toBe(true);
  expect(hour.error()).toBeUndefined();

  agent.scope = signedIn(600);
  const short = await follow();
  await wait(598_000);
  expect(short.ended).toBe(false);
  await wait(1_500);
  expect(short.ended).toBe(true);
  agent.scope = signedIn(86400);

  const busy = await follow();
  reads.mockClear();
  const expected = [];
  while (!busy.ended) {
    expected.push(await fail());
    await wait(1_001);
  }
  // D1 allows 1,000 queries for one request.
  expect(reads.mock.calls.length).toBeLessThan(450);
  const { heard, cursor } = busy;
  expect([...heard(), ...(await poll(cursor())).heard!]).toEqual(expected);
});

test("one person's agents hold a limited number of connections", async () => {
  const { follow, calls } = await setup();
  const streams = [];
  for (let i = 0; i < 50; i++) streams.push(await follow());
  expect(streams.every(({ messages }) => messages[0].method?.endsWith("/active"))).toBe(true);
  expect((await follow()).error()).toMatch(/too many open event connections/);
  expect((await calls())[0]).toMatchObject({ outcome: "failed", target: "run.failed" });
  streams[0].leave();
  await wait(10);
  expect((await follow()).error()).toBeUndefined();
});

test("events wait while access from a group has ended with the browser sign-in", async () => {
  const { db, fail, follow, poll } = await setup();
  const until = (seconds: number) =>
    db.exec(`UPDATE users SET groups_expiry=unixepoch()+${seconds} WHERE id='alex'`);
  db.exec(`UPDATE teams SET groups_json='["ops"]'; UPDATE users SET groups_json='["ops"]';
    INSERT INTO teams(id,name,attributes) VALUES('direct','direct','{}');
    INSERT INTO team_grants(id,team_id,workspace_id,attributes)
      VALUES('g','direct','ws-prod','{"access":"read"}');
    INSERT INTO team_memberships VALUES('direct','alex')`);
  // Still a member without the group, so nothing is missing.
  until(-1);
  const { cursor } = await poll(null);
  db.exec("DELETE FROM team_memberships WHERE team_id='deployers'");
  until(3600);
  const stream = await follow(undefined, cursor);
  const day = await fail();
  await wait(1010);
  expect(stream.heard()).toEqual([day]);

  until(-1);
  const night = await fail();
  await wait(1010);
  expect(stream.heard()).toEqual([day]);
  expect(stream.error()).toMatch(/returns when they open https:\/\/terroir\.test in a browser/);
  // Whether the workspace is hidden, missing or one of those that return.
  for (const name of ["own", "prod", "missing"])
    expect((await poll(stream.cursor(), 1, { workspace: name })).error, name).toBe(stream.error());
  // Nobody has to sign in for a workspace that does not need it, or for one
  // that is closed to agents anyway.
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')");
  expect((await poll(stream.cursor())).error).toMatch(/in a browser/);
  expect((await poll(stream.cursor(), 1, { workspace: "prod" })).heard).toEqual([]);
  db.exec("UPDATE agent_rules SET level='none' WHERE workspace_id='ws-own'");
  expect((await poll(stream.cursor())).heard).toEqual([]);
  db.exec("UPDATE agent_rules SET level='view' WHERE workspace_id='ws-own'");
  until(3600);
  expect((await poll(stream.cursor())).heard).toEqual([night]);
});

test("recent activity lists the workspaces that an agent followed", async () => {
  const { db, fail, poll, follow, calls } = await setup();
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-prod','view')");
  for (const name of ["own", "prod", "own"]) await poll(null, 1, { workspace: name });
  const rows = async () =>
    (await calls()).map(({ workspaceId, calls }) => [workspaceId, calls] as const);
  expect(await rows()).toEqual([
    ["ws-prod", 1],
    ["ws-own", 2],
  ]);
  await wait(120_000);
  await follow("own");
  await wait(120_000);
  expect((await rows())[0]).toEqual(["ws-own", 1]);
  await fail();
  await wait(1010);
  // Nothing else was sent, so the connection added one entry for each.
  expect((await rows()).slice(0, 2)).toEqual([
    ["ws-own", 1],
    ["ws-own", 1],
  ]);
});

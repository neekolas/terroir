// Owner: state. Run with pnpm integration node tests/state/check.ts [seed [path]]
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fc from "fast-check";

const origin = new URL(process.env.APP_ORIGIN!);
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(origin.protocol, "https:");
const { TERROIR_TOKEN: token, TERROIR_ORG: org } = process.env;
assert(token && org);
const workspaces = "/api/v2/organizations/" + encodeURIComponent(org) + "/workspaces";

type Resource = { id: string; attributes: Record<string, unknown> };
async function exchange(path: string, method: string, status: number, body?: unknown) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin.origin);
  const signed = url.pathname.startsWith("/signed/");
  const response = await fetch(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: signed
      ? { "Content-Type": "application/octet-stream" }
      : { "Content-Type": "application/vnd.api+json", Authorization: "Bearer " + token },
    body: body === undefined ? undefined : signed ? String(body) : JSON.stringify(body),
  });
  assert.equal(
    response.status,
    status,
    signed ? method + " signed state" : method + " " + url.pathname,
  );
  return response;
}
async function request<T = Resource>(path: string, method: string, status: number, body?: unknown) {
  const response = await exchange(path, method, status, body);
  if (status === 201 || method === "GET") return ((await response.json()) as { data: T }).data;
  await response.body?.cancel();
}

const operations = ["next", "equal", "force", "relock", "oldest", "newest", "replay"] as const;
type Command = (typeof operations)[number];
type Ticket = {
  id: string;
  epoch: number;
  serial: number;
  force: boolean;
  body: string;
  put: (status: number, changed?: boolean) => Promise<string | null>;
};
const digest = (algorithm: string, body: string) =>
  createHash(algorithm).update(body).digest("hex");
const observed = ({ id, attributes }: Resource) => [id, attributes.serial, attributes.sha256];
const expected = ({ id, serial, body }: Ticket) => [id, serial, digest("sha256", body)];

async function createWorkspace() {
  const created = await request(workspaces, "POST", 201, {
    data: {
      type: "workspaces",
      attributes: { name: "fence-" + randomUUID(), "execution-mode": "local" },
    },
  });
  assert(created);
  return "/api/v2/workspaces/" + created.id;
}

async function history(commands: Command[]) {
  const lineage = randomUUID();
  const path = await createWorkspace();
  const action = (name: string, status = 200) => request(path + "/actions/" + name, "POST", status);

  // The client retains outstanding uploads across lock changes. Only one per
  // epoch can be live. A force push may rewind serial but cannot cross epochs.
  let epoch = 0;
  let attempt = 0;
  const outstanding: Ticket[] = [];
  const published: Ticket[] = [];
  const staged: Ticket[] = [];
  const live = () => outstanding.find((ticket) => ticket.epoch === epoch);

  function post(
    { serial, force, body }: Pick<Ticket, "serial" | "force" | "body">,
    status: number,
  ) {
    return request(path + "/state-versions", "POST", status, {
      data: {
        type: "state-versions",
        attributes: { serial, lineage, force, md5: digest("md5", body) },
      },
    });
  }
  async function reserve(serial: number, force = false) {
    const body = JSON.stringify({
      version: 4,
      terraform_version: "1.17.3",
      lineage,
      serial,
      outputs: { attempt: { type: "number", value: ++attempt } },
      resources: [],
    });
    const pending = live();
    if (pending) {
      await post({ serial, force, body }, 409);
      assert.equal((await post(pending, 201))?.id, pending.id);
      return;
    }
    const ticket = await post({ serial, force, body }, 201);
    const url = ticket?.attributes["hosted-state-upload-url"];
    assert(ticket && typeof url === "string");
    outstanding.push({
      id: ticket.id,
      epoch,
      serial,
      force,
      body,
      put: async (status, changed) => {
        const response = await exchange(url, "PUT", status, changed ? body + " " : body);
        await response.body?.cancel();
        return response.headers.get("X-Terroir-State-Current");
      },
    });
  }

  async function checkHead() {
    const head = await request(path + "/current-state-version", "GET", 200);
    assert(head);
    assert.deepEqual(observed(head), expected(published[0]));
  }
  async function deliver(ticket: Ticket) {
    const promote =
      ticket.epoch === epoch && (ticket.force || ticket.serial > (published[0]?.serial ?? -1));
    const current = await ticket.put(promote ? 200 : 409);
    if (promote) assert.equal(current, "true");
    (promote ? published : staged).unshift(ticket);
    if (!promote) await ticket.put(409);
    await checkHead();
  }

  let locked = false;
  try {
    await action("lock");
    locked = true;
    await reserve(0);
    await deliver(outstanding.pop()!);
    const first = published[0];
    for (const operation of commands) {
      const serial = published[0].serial;
      switch (operation) {
        case "next":
          await reserve(serial + 1);
          break;
        case "equal":
          await reserve(serial);
          break;
        case "force":
          await reserve(Math.max(serial - 1, 0), true);
          break;
        case "relock":
          if (live()) {
            await action("unlock", 422);
            await action("force-unlock");
          } else await action("unlock");
          await action("lock");
          epoch++;
          break;
        case "oldest":
        case "newest": {
          const ticket = operation === "oldest" ? outstanding.shift() : outstanding.pop();
          if (ticket) await deliver(ticket);
          else await action("lock", 409);
          break;
        }
        case "replay":
          await published[0].put(200);
          await published[0].put(409, true);
          await checkHead();
          break;
      }
    }
    while (outstanding.length) await deliver(outstanding.pop()!);
    if (epoch === first.epoch) assert.equal((await post(first, 201))?.id, first.id);
    await action("unlock");
    locked = false;
    await post(first, 409);
    const current = published[0].id === first.id;
    assert.equal(await first.put(200), String(current));
    const replayed = await request("/api/v2/state-versions/" + first.id, "GET", 200);
    assert.equal(replayed?.attributes["is-current"], current);
    await checkHead();
    for (const [route, versions] of [
      ["state-versions", published],
      ["staged-states", staged],
    ] as const) {
      const list = await request<Resource[]>(path + "/" + route, "GET", 200);
      assert(list);
      assert.deepEqual(list.map(observed), versions.map(expected));
      // Metadata alone cannot show that a retry left the raw object untouched.
      for (const { id, body } of versions) {
        const grant = await exchange("/api/v2/" + route + "/" + id + "/download", "GET", 307);
        const url = grant.headers.get("location");
        assert(url && new URL(url, origin).pathname.startsWith("/signed/"));
        const raw = await exchange(url, "GET", 200);
        assert.equal(await raw.text(), body);
      }
    }
  } finally {
    if (locked) await action("force-unlock").catch(() => {});
    await request(path, "DELETE", 204);
  }
}

// Near the output token limit, changing 9 to 10 used to split enough
// strings across reads to make a previously accepted state fail with 413.
async function rollback() {
  const path = await createWorkspace();
  const lineage = "case";
  const example = {
    sensitive: true,
    type: ["list", "string"],
    value: Array(49_977).fill("a".repeat(21)),
  };
  const state = (serial: number) =>
    JSON.stringify({ version: 4, lineage, serial, outputs: { example }, resources: [] });
  const body = state(9);
  try {
    await request(path + "/actions/lock", "POST", 200);
    const first = await request(path + "/state-versions", "POST", 201, {
      data: {
        type: "state-versions",
        attributes: {
          serial: 9,
          lineage,
          md5: digest("md5", body),
          state: Buffer.from(body).toString("base64"),
        },
      },
    }).finally(() => request(path + "/actions/unlock", "POST", 200));
    assert(first);
    const route = "/api/v2/state-versions/" + first.id + "/actions/rollback";
    const review = { expectedHeadId: first.id, reason: "Restore the reviewed outputs" };
    const restored = await request(route, "POST", 201, review);
    assert(restored && restored.id !== first.id);
    await request(route, "POST", 409, review);
    const current = await request(path + "/current-state-version", "GET", 200);
    assert(current);
    assert.deepEqual(observed(current), [restored.id, 10, digest("sha256", state(10))]);
  } finally {
    await request(path, "DELETE", 204);
  }
}

const seed = Number(process.argv[2] ?? 2417);
assert(Number.isSafeInteger(seed));
await fc.assert(
  fc.asyncProperty(
    fc.array(fc.constantFrom(...operations), { minLength: 1, maxLength: 9 }),
    history,
  ),
  {
    seed,
    path: process.argv[3],
    numRuns: 10,
    plugins: [fc.interruptAfterTimeLimit(60_000, { failOnInterrupt: true })],
    examples: [
      // Same principal and unchanged head. Only the lock epoch invalidates the upload.
      [["next", "relock", "oldest", "next"]],
      // Newer force upload commits before the stale force upload arrives.
      [["next", "force", "newest", "force", "relock", "force", "newest", "oldest", "replay"]],
    ],
  },
);
await rollback();
console.log("State upload histories and rollback passed, seed", seed);

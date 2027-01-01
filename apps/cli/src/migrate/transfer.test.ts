import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { MigrationError, type Api, type Resource, type Workspace } from "./model.ts";
import { transfer, type Receipt } from "./transfer.ts";

const file = readFileSync(
  new URL("../../../../tests/fixtures/go-tfe/state-version.json", import.meta.url),
);
const sha256 = createHash("sha256").update(file).digest("hex");
const { lineage, serial } = JSON.parse(file.toString());
const workspace: Workspace = {
  id: "ws-source",
  name: "app",
  projectId: "prj-main",
  version: "1.17.3",
  mode: "remote",
  directory: "",
  stateId: "sv-source",
  serial,
  warnings: [],
  blockers: [],
};
const target = { id: "ws-target", name: "app" };

function side(source: boolean) {
  const id = source ? workspace.id : target.id;
  const base = "/workspaces/" + id;
  function version(): Resource {
    return {
      type: "state-versions",
      id: source ? "sv-source" : "sv-target",
      attributes: {
        status: "finalized",
        serial,
        lineage,
        sha256,
        "is-current": true,
        "marker-pending": false,
        "hosted-state-download-url": "https://storage.invalid/private-link",
      },
    };
  }
  const state = {
    head: source ? version() : (null as Resource | null),
    ticket: null as Resource | null,
    reason: "",
    readable: true,
    body: file,
    corrupt: false,
    pending: false,
    fail: "",
    runs: [] as Resource[],
    extra: [] as Resource[],
    staged: [] as Resource[],
    writes: [] as string[],
    declaration: undefined as unknown,
  };
  function write(action: string) {
    state.writes.push(action);
    if (state.fail === action) throw Error("private-link secret-token");
  }
  function details(): Resource {
    return {
      id,
      type: "workspaces",
      attributes: {
        name: "app",
        "iac-managed": !source,
        "auto-apply": false,
        "global-remote-state": false,
        "project-remote-state": false,
        "execution-mode": "remote",
        "terraform-version": "1.17.3",
        locked: !!state.reason,
        [source ? "locked-reason" : "lock-reason"]: state.reason,
        permissions: { "can-read-state-versions": state.readable },
      },
      relationships: {
        organization: { data: { id: "org" } },
        project: { data: { id: workspace.projectId } },
        "current-state-version": { data: state.head ? { id: state.head.id } : null },
      },
    };
  }
  const api: Api = {
    endpoint: { origin: "https://" + id + ".invalid", org: "org", token: "secret-token" },
    async get(path) {
      if (path === base) return details();
      if (path === base + "/current-state-version") return state.head;
      if (path === "/state-versions/sv-target") return state.ticket;
      throw Error(path);
    },
    async list(path) {
      if (path === base + (source ? "/runs?filter[status_group]=non_final" : "/runs"))
        return state.runs;
      if (path === base + "/staged-states") return state.staged;
      if (path === base + "/state-versions")
        return [...state.extra, ...(state.head ? [state.head] : [])];
      throw Error(path);
    },
    async post(path, body) {
      if (path === base + "/actions/lock") {
        state.reason = (body as { reason: string }).reason;
        write("lock");
      } else if (path === base + "/actions/unlock") {
        state.reason = "";
        write("unlock");
      } else if (path === base + "/state-versions") {
        state.declaration = body;
        state.ticket ??= {
          id: "sv-target",
          type: "state-versions",
          attributes: {
            status: "pending",
            "hosted-state-upload-url": "https://target.invalid/private-link",
          },
        };
        write("reserve");
        return state.ticket;
      } else throw Error(path);
      return details();
    },
    async upload(url, bytes) {
      if (!state.ticket || !url.endsWith("/private-link")) throw Error();
      if (state.fail === "before-upload") throw Error("private-link");
      state.body = Buffer.from(bytes);
      state.head = version();
      state.head.attributes["marker-pending"] = state.pending;
      state.ticket = null;
      write("upload");
    },
    async download() {
      return state.corrupt ? Buffer.from("private-link") : state.body;
    },
  };
  return { api, state };
}

function setup(empty = false) {
  const from = side(true),
    to = side(false);
  const receipts: Receipt[] = [];
  if (empty) from.state.head = null;
  const ws = empty ? { ...workspace, stateId: null, serial: undefined } : workspace;
  const run = (receipt = receipts.at(-1)) =>
    transfer(from.api, to.api, ws, target, receipt, (r) => receipts.push(r), file.length);
  return { source: from.state, dest: to.state, run, receipts };
}

test("copy the unmodified go-tfe state, verify the readback and keep only the source locked", async () => {
  const { source, dest, run, receipts } = setup();
  const result = await run();
  expect(result).toMatchObject({
    stage: "verified",
    targetStateId: "sv-target",
    sha256,
    bytes: file.length,
  });
  expect(dest.declaration).toEqual({
    data: {
      type: "state-versions",
      attributes: {
        serial: 5,
        lineage,
        force: false,
        md5: "9ffc284bef2b4b866ec745a217fd6f2e",
      },
    },
  });
  expect(dest.body.equals(file)).toBe(true);
  expect(JSON.stringify(receipts)).not.toMatch(/private-link|secret-token|9023256633839603543/);
  expect(await run()).toEqual(result);
  expect(source.writes).toEqual(["lock"]);
  expect(dest.writes).toEqual(["lock", "reserve", "upload", "unlock"]);
});

test.each(["lock", "reserve", "upload", "unlock"])(
  "reconcile a lost destination %s response",
  async (action) => {
    const { dest, run } = setup();
    dest.fail = action;
    await expect(run()).rejects.toThrow("Transfer interrupted");
    dest.fail = "";
    expect((await run()).stage).toBe("verified");
    expect(dest.writes.filter((w) => w === "upload")).toHaveLength(1);
    expect(dest.writes.filter((w) => w === "unlock")).toHaveLength(1);
  },
);

test("resume an empty source only with positive read permission and a confirmed empty target", async () => {
  const { source, dest, run } = setup(true);
  source.readable = false;
  await expect(run()).rejects.toThrow("permission");
  expect(source.writes).toEqual([]);
  source.readable = true;
  const result = await run();
  expect(await run()).toEqual(result);
  expect(result).toMatchObject({ stage: "verified", sourceStateId: null });
  expect(dest.writes).toEqual(["lock", "unlock"]);
  source.head = side(true).state.head;
  await expect(run()).rejects.toThrow("Source state changed");
});

test.each(["runs", "extra", "staged"] as const)(
  "reject destination %s before locking",
  async (key) => {
    const { source, dest, run } = setup();
    dest[key].push(source.head!);
    await expect(run()).rejects.toThrow(MigrationError);
    expect(source.writes).toEqual([]);
    expect(dest.writes).toEqual([]);
  },
);

test("reject active source runs and unrelated locks", async () => {
  const { source, dest, run } = setup();
  source.runs.push({ type: "runs", id: "run-live", attributes: { status: "applying" } });
  await expect(run()).rejects.toThrow("pending source runs");
  source.runs = [];
  dest.reason = "other";
  await expect(run()).rejects.toThrow("lock");
  expect(source.writes).toEqual([]);
  expect(dest.writes).toEqual([]);
});

test("keep the destination locked until publication and raw verification both succeed", async () => {
  const { source, dest, run, receipts } = setup();
  dest.pending = true;
  await expect(run()).rejects.toThrow("verification");
  dest.head!.attributes["marker-pending"] = false;
  dest.corrupt = true;
  await expect(run()).rejects.toThrow("verification");
  dest.corrupt = false;
  const r = receipts.at(-1)!;
  await expect(run({ ...r, scope: "other" })).rejects.toThrow("receipt");
  dest.head!.id = "sv-different";
  await expect(run()).rejects.toThrow("conflicts");
  dest.head!.id = "sv-target";
  source.reason = "";
  await expect(run()).rejects.toThrow("lock");
  expect(dest.writes).toEqual(["lock", "reserve", "upload"]);
});

test("malformed state errors never contain raw state", async () => {
  const { source, dest, run } = setup();
  source.corrupt = true;
  await expect(run()).rejects.toThrow("Transfer interrupted");
  expect(dest.writes).not.toContain("reserve");
});

test("retry only a pending upload with the same reservation", async () => {
  const { dest, run } = setup();
  dest.fail = "before-upload";
  await expect(run()).rejects.toThrow("Transfer interrupted");
  dest.fail = "";
  expect((await run()).stage).toBe("verified");
  expect(dest.writes).toEqual(["lock", "reserve", "upload", "unlock"]);
});

test("do not repeat an expired or missing upload", async () => {
  const { dest, run } = setup();
  dest.fail = "before-upload";
  await expect(run()).rejects.toThrow("Transfer interrupted");
  dest.ticket = null;
  await expect(run()).rejects.toThrow("expired");
  expect(dest.writes).toEqual(["lock", "reserve"]);
});

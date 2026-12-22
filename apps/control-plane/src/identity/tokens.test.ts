import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import { ApiError, type AppEnv, type Env, type Principal } from "../platform";
import { registerTokens } from "./tokens";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));

function service(db: DatabaseSync) {
  db.exec(directorySchema);
  db.exec(`INSERT INTO users(id,email,subject,org_role) VALUES
      ('owner','owner@example.test','owner','member'),('admin','admin@example.test','admin','admin'),
      ('peer','peer@example.test','peer','admin'),('member','member@example.test','member','member');
    INSERT INTO teams(id,name,attributes) VALUES('team','team','{}');
    INSERT INTO api_tokens(id,hash,kind,subject,metadata) VALUES
      ('at-owner','1','user','owner','{}'),('at-admin','2','user','admin','{}'),
      ('at-peer','3','user','peer','{}'),('at-team','4','team','team','{}'),
      ('at-org','5','organization','acme','{}');`);
  const prepare = (sql: string, args: SQLInputValue[] = []): unknown => ({
    bind: (...values: SQLInputValue[]) => prepare(sql, values),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  const session = {
    prepare: (sql: string) => prepare(sql),
    batch: (queries: { all(): unknown }[]) => Promise.all(queries.map((q) => q.all())),
  } as unknown as D1DatabaseSession;
  const env = {
    ORG_NAME: "acme",
    OWNER_EMAIL: "owner@example.test",
    DB: { withSession: () => session },
  } as unknown as Env;
  return async (id: string, method: string, path: string, tokenId?: string) => {
    const principal: Principal = {
      id,
      kind: "user",
      name: id,
      owner: id === "owner",
      tokenId,
      scope: tokenId ? undefined : "access:" + (Math.floor(Date.now() / 1000) + 60),
    };
    const app = new Hono<AppEnv>();
    app.use(async (c, next) => {
      c.set("principal", principal);
      c.set("db", session);
      await next();
    });
    app.onError((e, c) => c.body(null, (e instanceof ApiError ? e.status : 500) as 403));
    registerTokens(app);
    const body = method === "POST" ? JSON.stringify({ data: { attributes: {} } }) : undefined;
    return (await app.request("/api/v2/" + path, { method, body }, env)).status;
  };
}

const organization = "organizations/acme/authentication-token";
const targets = [
  ["users/owner/authentication-tokens", "authentication-tokens/at-owner"],
  ["teams/team/authentication-tokens", "authentication-tokens/at-team"],
  [organization, organization],
];

// Owner: identity. The owner left and cannot sign in. Someone else must be able
// to end what the owner can still use, without gaining a credential of their own.
test("an admin's browser session can find and end the owner's and shared tokens", async () => {
  using db = new DatabaseSync(":memory:");
  const request = service(db);
  for (const [list, token] of targets) {
    expect(await request("admin", "GET", list)).toBe(200);
    expect(await request("admin", "POST", list)).toBe(403);
    expect(await request("admin", "DELETE", token)).toBe(204);
  }
  expect(await request("admin", "GET", "organizations/acme/team-tokens")).toBe(200);
  expect(await request("admin", "GET", "users/peer/authentication-tokens")).toBe(403);
  expect(await request("admin", "DELETE", "authentication-tokens/at-peer")).toBe(403);
  expect(db.prepare("SELECT id FROM api_tokens ORDER BY id").all()).toEqual([
    { id: "at-admin" },
    { id: "at-peer" },
  ]);
});

test("a member or an admin's API token cannot see or end them", async () => {
  using db = new DatabaseSync(":memory:");
  const request = service(db);
  for (const [list, token] of targets)
    for (const [method, path] of [
      ["GET", list],
      ["DELETE", token],
    ]) {
      expect(await request("member", method, path)).toBe(403);
      expect(await request("admin", method, path, "at-admin")).toBe(403);
    }
  expect(db.prepare("SELECT count(*) AS n FROM api_tokens").get()).toEqual({ n: 5 });
});

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorResponse } from "@terroir-infra/tfe-protocol";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import { ApiError, type AppEnv, type Env } from "../platform";
import { registerVariables } from "../variables";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

// Production handlers, permissions and SQL. The team can edit variables and
// variable sets and plan in its own workspace, but not in production.
function host() {
  const db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec(`
    INSERT INTO projects(id,name) VALUES('prj-p','p');
    INSERT INTO teams(id,name,attributes) VALUES('editors','editors','{}'),('admins','admins','{}');
    INSERT INTO api_tokens(id,hash,kind,subject) VALUES('at-editors','a','team','editors'),('at-admins','b','team','admins');
  `);
  const settings = {
    assessmentsEnabled: false,
    globalRemoteState: false,
    projectRemoteState: false,
  };
  const add = db.prepare("INSERT INTO workspaces(id,name,project_id,settings) VALUES(?,?,?,?)");
  for (const name of ["prod", "own"])
    add.run("ws-" + name, name, "prj-p", JSON.stringify(settings));
  const grant = db.prepare(
    "INSERT INTO team_grants(id,team_id,project_id,workspace_id,attributes) VALUES(?,?,?,?,?)",
  );
  grant.run("g1", "admins", "prj-p", null, JSON.stringify({ access: "admin" }));
  const sets = { "project-access": { "variable-sets": "write" }, "workspace-access": {} };
  grant.run("g2", "editors", "prj-p", null, JSON.stringify({ access: "custom", ...sets }));
  const prod = { access: "custom", runs: "read", variables: "write" };
  grant.run("g4", "editors", null, "ws-prod", JSON.stringify(prod));
  grant.run("g3", "editors", null, "ws-own", JSON.stringify({ access: "write" }));
  const session = {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bind = (...args: SQLInputValue[]) => ({
        first: () => stmt.get(...args) ?? null,
        all: () => ({
          results: stmt.all(...args),
          meta: db.prepare("SELECT changes() changes").get(),
        }),
      });
      return { ...bind(), bind };
    },
    batch: async (queries: { all(): unknown }[]) => queries.map((q) => q.all()),
  };
  const records = new Map<string, { version: number; value: unknown }>();
  const store = {
    getByName: (name: string) => {
      const read = () => structuredClone(records.get(name) ?? { version: 0, value: null });
      return {
        readRecord: read,
        variableRefs: () => [],
        compareAndSet(_key: string, version: number, value: unknown) {
          if (read().version !== version) return false;
          records.set(name, structuredClone({ version: version + 1, value }));
          return true;
        },
      };
    },
  };
  const env = {
    ORG_NAME: "acme",
    OWNER_EMAIL: "owner@example.test",
    PQ_KEK_PRIV_V1: Buffer.alloc(32, 7).toString("base64"),
    DB: { withSession: () => session },
    WORKSPACES: store,
    VARIABLE_SETS: store,
  } as unknown as Env;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const team = c.req.header("X-Team")!;
    c.set("db", env.DB.withSession("first-primary"));
    c.set("principal", { kind: "team", id: team, name: team, owner: false, tokenId: "at-" + team });
    await next();
  });
  app.onError((error) => {
    if (error instanceof ApiError) return errorResponse(error.status, error.message);
    throw error;
  });
  registerVariables(app);
  return async (team: string, method: string, path: string, data: unknown) => {
    const body = JSON.stringify({ data });
    const response = await app.request(
      "/api/v2" + path,
      { method, headers: { "X-Team": team }, body },
      env,
    );
    const text = await response.text();
    return { status: response.status, id: text ? JSON.parse(text).data?.id : undefined };
  };
}

const variable = (attributes: object) => ({ type: "vars", attributes });
const secret = { key: "TOKEN", category: "env", value: "hidden", sensitive: true };

test("a stored secret cannot be redirected to another input without supplying it again", async () => {
  const call = host();
  const vars = "/workspaces/ws-own/vars";
  const { id } = await call("editors", "POST", vars, variable(secret));
  const patch = async (attributes: object) =>
    (await call("editors", "PATCH", `${vars}/${id}`, variable(attributes))).status;
  expect(await patch({ key: "label" })).toBe(422);
  expect(await patch({ category: "terraform" })).toBe(422);
  // Clients may repeat unchanged fields next to the one they edit.
  expect(await patch({ key: "TOKEN", category: "env", description: "rotated monthly" })).toBe(200);
  expect(await patch({ key: "label", category: "terraform", value: "new" })).toBe(200);
  expect(await patch({ hcl: true })).toBe(422);
  expect(await patch({ hcl: true, value: '"new"' })).toBe(200);
});

test("only a project admin can extend a set with secrets to another workspace", async () => {
  const call = host();
  const own = [{ type: "workspaces", id: "ws-own" }];
  const both = [...own, { type: "workspaces", id: "ws-prod" }];
  const create = async (name: string) => {
    const set = await call("admins", "POST", "/organizations/acme/varsets", {
      type: "varsets",
      attributes: { name },
      relationships: {
        parent: { data: { type: "projects", id: "prj-p" } },
        workspaces: { data: [{ type: "workspaces", id: "ws-prod" }] },
      },
    });
    return "/varsets/" + set.id;
  };
  const plain = await create("plain");
  const { sensitive: _, ...open } = secret;
  await call("admins", "POST", plain + "/relationships/vars", variable(open));
  const attach = "/relationships/workspaces";
  expect((await call("editors", "POST", plain + attach, own)).status).toBe(204);

  const path = await create("secret");
  await call("admins", "POST", path + "/relationships/vars", variable(secret));
  const replace = (workspaces: unknown[]) => ({
    type: "varsets",
    attributes: {},
    relationships: { workspaces: { data: workspaces } },
  });
  expect((await call("editors", "POST", path + attach, own)).status).toBe(403);
  expect((await call("editors", "PATCH", path, replace(both))).status).toBe(403);
  expect((await call("admins", "POST", path + attach, own)).status).toBe(204);
  expect((await call("editors", "POST", path + attach, own)).status).toBe(204);
  expect((await call("editors", "DELETE", path + attach, own)).status).toBe(204);
  expect((await call("editors", "POST", path + attach, own)).status).toBe(403);
});

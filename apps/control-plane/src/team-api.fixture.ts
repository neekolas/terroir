import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorResponse } from "@terroir-infra/tfe-protocol";
import { Hono } from "hono";
import { ApiError, type App, type AppEnv, type Env, type Principal } from "./platform";
import { directorySchema } from "../../../tests/d1";

// Mount production handlers, permissions and SQL for one project with the
// workspaces "prod" and "own". Each caller is a team with the given grants,
// except "organization", the organization token, and "admin-user", a user with
// the organization admin role. "browser:<user>" is that user signed in through Access.
export function teamApi(
  register: (app: App) => void,
  teams: Record<string, { project?: object; prod?: object; own?: object }>,
  workspaceStub: object = {},
) {
  const db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
  db.exec("INSERT INTO projects(id,name) VALUES('prj-p','p')");
  const settings = {
    assessmentsEnabled: false,
    globalRemoteState: false,
    projectRemoteState: false,
  };
  const add = db.prepare("INSERT INTO workspaces(id,name,project_id,settings) VALUES(?,?,?,?)");
  for (const name of ["prod", "own"])
    add.run("ws-" + name, name, "prj-p", JSON.stringify(settings));
  const token = db.prepare("INSERT INTO api_tokens(id,hash,kind,subject) VALUES(?,?,?,?)");
  token.run("at-organization", "organization", "organization", "acme");
  db.exec(`INSERT INTO users(id,email,subject,org_role)
    VALUES('admin-user','admin@example.test','sub','admin')`);
  token.run("at-admin-user", "admin-user", "user", "admin-user");
  const grant = db.prepare(
    "INSERT INTO team_grants(id,team_id,project_id,workspace_id,attributes) VALUES(?,?,?,?,?)",
  );
  for (const [team, { project, prod, own }] of Object.entries(teams)) {
    db.prepare("INSERT INTO teams(id,name,attributes) VALUES(?,?,'{}')").run(team, team);
    token.run("at-" + team, team, "team", team);
    if (project) grant.run(team + 1, team, "prj-p", null, JSON.stringify(project));
    if (prod) grant.run(team + 2, team, null, "ws-prod", JSON.stringify(prod));
    if (own) grant.run(team + 3, team, null, "ws-own", JSON.stringify(own));
  }
  const session = {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bind = (...args: SQLInputValue[]) => ({
        first: (column?: string) => {
          const row = stmt.get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        run: () => stmt.run(...args),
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
  const store = (stub: object) => ({
    getByName: (name: string) => ({
      ...stub,
      readRecord: (key: string) =>
        structuredClone(records.get(name + key) ?? { version: 0, value: null }),
      variableRefs: () => [],
      compareAndSet(key: string, version: number, value: unknown) {
        if ((records.get(name + key)?.version ?? 0) !== version) return false;
        records.set(name + key, structuredClone({ version: version + 1, value }));
        return true;
      },
    }),
  });
  const env = {
    ORG_NAME: "acme",
    OWNER_EMAIL: "owner@example.test",
    APP_ORIGIN: "https://terroir.test",
    SIGNED_URL_HMAC_SECRET: "s".repeat(32),
    PQ_KEK_PRIV_V1: Buffer.alloc(32, 7).toString("base64"),
    DB: { withSession: () => session },
    WORKSPACES: store(workspaceStub),
    VARIABLE_SETS: store({}),
  } as unknown as Env;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const caller = c.req.header("X-Caller");
    c.set("db", env.DB.withSession("first-primary"));
    if (caller?.startsWith("browser:"))
      c.set("principal", {
        kind: "user",
        id: caller.slice(8),
        name: caller,
        owner: false,
        scope: "access:" + (Date.now() / 1000 + 3600),
      });
    else if (caller) {
      const organization = caller === "organization";
      const kind = organization ? "organization" : caller === "admin-user" ? "user" : "team";
      const id = organization ? env.ORG_NAME : caller;
      const principal: Principal = {
        kind,
        id,
        name: caller,
        owner: false,
        tokenId: "at-" + caller,
      };
      c.set("principal", principal);
    }
    await next();
  });
  app.onError((error) => {
    if (error instanceof ApiError) return errorResponse(error.status, error.message);
    throw error;
  });
  register(app);
  const call = async (caller: string, method: string, path: string, data?: unknown) => {
    const signed = path.startsWith("https:");
    const internal = path.startsWith("/api/internal/");
    const response = await app.request(
      signed || internal ? path : "/api/v2" + path,
      signed
        ? { method, body: String(data) }
        : {
            method,
            headers: { "X-Caller": caller },
            body: method === "GET" ? undefined : JSON.stringify(internal ? data : { data }),
          },
      env,
    );
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : {};
    return { status: response.status, data: internal ? parsed : parsed.data };
  };
  return { call, db, env };
}

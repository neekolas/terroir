import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import { registerDirectory } from "../directory";
import { registerIdentity } from "../identity";
import { ApiError, type AppEnv, type Env } from "../platform";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

// Each request comes from the token of the named team, from "member", or from
// the owner.
function host(db: DatabaseSync) {
  db.exec(directorySchema);
  db.exec(`INSERT INTO projects(id,name) VALUES('a','A'),('b','B');
    INSERT INTO users(id,email,subject) VALUES('u','owner@example.test','sub');
    INSERT INTO api_tokens(id,hash,kind,subject) VALUES('owner','owner','user','u');`);
  for (const id of ["ws-1", "ws-2"])
    db.prepare(
      `INSERT INTO workspaces(id,name,project_id,settings) VALUES(?,?,'a',
        '{"tags":[],"assessmentsEnabled":false,"globalRemoteState":false,"projectRemoteState":false}')`,
    ).run(id, id);
  const session = {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bind = (...args: SQLInputValue[]) => ({
        first(column?: string) {
          const row = stmt.get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: stmt.run(...args) }),
      });
      return { ...bind(), bind };
    },
    batch: (queries: { all(): unknown }[]) => queries.map((q) => q.all()),
  };
  const applying = new Set<string>();
  const canceled: string[] = [];
  let snapshot: unknown = null;
  const env = {
    ORG_NAME: "acme",
    OWNER_EMAIL: "owner@example.test",
    DB: { withSession: () => session },
    PROJECTS: {
      getByName: () => ({
        readRecord: () => ({ version: 0, value: null }),
        compareAndSet: () => true,
      }),
    },
    WORKSPACES: {
      getByName: (id: string) => ({
        applying: () => applying.has(id.replace("workspace:", "")),
        queuePage: (cursor?: object) =>
          cursor
            ? { slots: [{ runId: id.replace("workspace:", "") + "-second" }], next: null }
            : {
                slots: [{ runId: id.replace("workspace:", "") + "-first" }],
                next: { after: 1, through: 2 },
              },
        livePhase: () => true,
        overview: () => ({ locked: false, activity: null }),
        configurationHeads: () => ({ reserved: 0 }),
        readRecord: () => ({ version: 0, value: null }),
        compareAndSet: () => true,
      }),
    },
    RUNS: {
      getByName: (id: string) => ({
        snapshot: () => snapshot,
        cancelMoved: () => canceled.push(id.replace("run:", "")),
      }),
    },
  } as unknown as Env;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("db", env.DB.withSession("first-primary"));
    const team = c.req.header("X-Test-Team");
    c.set(
      "principal",
      team
        ? team === "management"
          ? { kind: team, id: "run", name: team, owner: false, scope: "apply", tokenId: team }
          : {
              kind: team === "member" ? "user" : "team",
              id: team,
              name: team,
              owner: false,
              tokenId: team,
            }
        : { kind: "user", id: "u", name: "Owner", owner: true, tokenId: "owner" },
    );
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.message }, error.status as 400);
    throw error;
  });
  registerDirectory(app);
  registerIdentity(app);
  return {
    applying,
    canceled,
    async read(path: string) {
      const r = await app.request(path, {}, env);
      expect(r.status).toBe(200);
      return ((await r.json()) as { data: unknown }).data;
    },
    async request(method: string, path: string, body?: unknown, team?: string) {
      const headers: Record<string, string> = team ? { "X-Test-Team": team } : {};
      const r = await app.request(path, { method, headers, body: JSON.stringify(body) }, env);
      return r.status;
    },
    team(id: string, grants: Record<string, object>, flags = {}) {
      db.prepare("INSERT INTO teams(id,name,attributes) VALUES(?,?,?)").run(
        id,
        id,
        JSON.stringify({ "organization-access": flags }),
      );
      db.prepare("INSERT INTO api_tokens(id,hash,kind,subject) VALUES(?,?,'team',?)").run(
        id,
        id,
        id,
      );
      for (const [target, attributes] of Object.entries(grants))
        db.prepare(
          `INSERT INTO team_grants(id,team_id,${target.startsWith("ws-") ? "workspace_id" : "project_id"},attributes)
            VALUES(?,?,?,?)`,
        ).run(id + ":" + target, id, target, JSON.stringify(attributes));
    },
    // A person without an organization role who belongs to these teams.
    member(...teams: string[]) {
      db.exec(`INSERT INTO users(id,email,subject) VALUES('member','member@example.test','member');
        INSERT INTO api_tokens(id,hash,kind,subject) VALUES('member','member','user','member');`);
      for (const team of teams)
        db.prepare("INSERT INTO team_memberships(user_id,team_id) VALUES('member',?)").run(team);
    },
    // An approved bootstrap apply manages the organization for its owner.
    bootstrap(id: string) {
      const scope = "access:" + (Math.floor(Date.now() / 1000) + 300);
      db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
        SELECT 'ws-boot','platform-bootstrap','b',settings FROM workspaces LIMIT 1`);
      const owner = { kind: "user", id: "u", name: "owner@example.test", owner: true, scope };
      db.prepare("INSERT INTO api_tokens(id,hash,kind,subject,metadata) VALUES(?,?,?,?,?)").run(
        id,
        id,
        "management",
        "receipt",
        JSON.stringify({ workspaceId: "ws-boot", runId: "run", phase: "apply" }),
      );
      snapshot = {
        id: "run",
        workspaceId: "ws-boot",
        bootstrap: true,
        phase: "apply",
        status: "applying",
        pins: {},
        confirmedBy: owner,
        apply: { id: "receipt", managementReady: true, dispatch: { stage: "sent" } },
      };
    },
    projectOf: (id: string) =>
      db.prepare("SELECT project_id FROM workspaces WHERE id=?").get(id)?.project_id,
  };
}

const admin = { access: "admin" };
const mover = { access: "custom", "workspace-access": { runs: "apply", move: true } };
const patch = (project: string) => ({
  data: {
    type: "workspaces",
    relationships: { project: { data: { type: "projects", id: project } } },
  },
});
const list = (...ids: string[]) => ({ data: ids.map((id) => ({ type: "workspaces", id })) });
const workspacePath = "/api/v2/organizations/acme/workspaces";
const workspaceBody = (attributes: object) => ({ data: { type: "workspaces", attributes } });

test("a workspace keeps its Terraform pin across settings edits and project moves", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  const pins = ["1.17.3", "1.16.7", "1.15.9", "1.14.9"];
  expect(await h.read("/api/v2/admin/terraform-versions")).toMatchObject(
    pins.map((version) => ({ attributes: { version, enabled: true } })),
  );
  for (const [i, version] of pins.entries()) {
    const name = "app-" + i;
    const ws = workspacePath + "/" + name;
    const pin = { "terraform-version": version };
    const create = i === 0 ? { name } : { name, ...pin };
    expect(await h.request("POST", workspacePath, workspaceBody(create))).toBe(201);
    expect(await h.read(ws)).toMatchObject({ attributes: pin });
    expect(await h.request("PATCH", ws, workspaceBody({ description: "Imported" }))).toBe(200);
    expect(await h.request("PATCH", ws, patch("b"))).toBe(200);
    expect(await h.read(ws)).toMatchObject({
      attributes: { ...pin, description: "Imported" },
      relationships: { project: { data: { id: "b" } } },
    });
  }
});

test("unavailable versions and bootstrap downgrades fail without changing a workspace", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  const create = (attrs: object) => h.request("POST", workspacePath, workspaceBody(attrs));
  const update = (name: string, pin: string) =>
    h.request("PATCH", workspacePath + "/" + name, workspaceBody({ "terraform-version": pin }));
  const older = { "terraform-version": "1.14.9" };
  const bootstrap = { name: "platform-bootstrap" };
  for (const version of ["latest", "~> 1.14", "1.14.8", null]) {
    expect(await create({ name: "app", "terraform-version": version })).toBe(422);
  }
  expect(await create({ name: "app" })).toBe(201);
  expect(await update("app", "1.14.9")).toBe(200);
  expect(await update("app", "1.14.8")).toBe(422);
  expect(await h.read(workspacePath + "/app")).toMatchObject({ attributes: older });
  expect(await create({ ...bootstrap, ...older })).toBe(422);
  expect(await create(bootstrap)).toBe(201);
  expect(await update(bootstrap.name, "1.14.9")).toBe(422);
  expect(await h.read(workspacePath + "/" + bootstrap.name)).toMatchObject({
    attributes: { "terraform-version": "1.17.3" },
  });
});

test("moving a workspace needs admin on both projects and on the workspace", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  h.team("move-right", { a: mover, b: mover });
  h.team("source-only", { a: admin, b: mover });
  h.team("destination-only", { a: mover, b: admin });
  h.team("direct", { "ws-1": admin, b: admin });
  h.team("projects-flag", { a: admin }, { "manage-projects": true });
  h.team("limited", { a: admin, b: admin, "ws-1": { access: "read", "override-project": true } });
  h.team("both", { a: admin, b: admin });
  h.team("managers", {}, { "manage-projects": true, "manage-workspaces": true });
  const routes = [
    (team: string, to: string) => h.request("PATCH", "/api/v2/workspaces/ws-1", patch(to), team),
    (team: string, to: string) =>
      h.request("POST", `/api/v2/projects/${to}/relationships/workspaces`, list("ws-1"), team),
  ];
  for (const route of routes) {
    for (const team of [
      "move-right",
      "source-only",
      "destination-only",
      "direct",
      "projects-flag",
      "limited",
    ]) {
      expect([403, 404], team).toContain(await route(team, "b"));
      expect(h.projectOf("ws-1"), team).toBe("a");
    }
    for (const team of ["both", "managers"]) {
      expect(await route(team, "b"), team).toBeLessThan(300);
      expect(h.projectOf("ws-1"), team).toBe("b");
      expect(await route(team, "a"), team).toBeLessThan(300);
    }
  }
});

test("a move cancels every queued run, drops direct GitHub trust and waits for an apply", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  db.exec(`INSERT INTO github_oidc_trust_rules(id,project_id,workspace_id,policy,revision) VALUES
    ('direct',NULL,'ws-1','{}','r'),('other',NULL,'ws-2','{}','r'),('project','a',NULL,'{}','r')`);
  const rules = () =>
    db
      .prepare("SELECT id FROM github_oidc_trust_rules ORDER BY id")
      .all()
      .map((r) => r.id);
  h.applying.add("ws-1");
  const path = "/api/v2/projects/b/relationships/workspaces";
  expect(await h.request("POST", path, list("ws-1", "ws-2"))).toBe(409);
  expect(await h.request("PATCH", "/api/v2/workspaces/ws-1", patch("b"))).toBe(409);
  expect([h.projectOf("ws-1"), h.projectOf("ws-2")]).toEqual(["a", "a"]);
  expect(h.canceled).toEqual([]);
  // An edit that keeps the project is not a move.
  expect(await h.request("PATCH", "/api/v2/workspaces/ws-1", patch("a"))).toBe(200);
  expect(h.canceled).toEqual([]);
  expect(rules()).toEqual(["direct", "other", "project"]);
  h.applying.clear();
  expect(await h.request("POST", path, list("ws-1"))).toBe(204);
  expect(h.canceled).toEqual(["ws-1-first", "ws-1-second"]);
  expect(rules()).toEqual(["other", "project"]);
  expect(await h.request("PATCH", "/api/v2/workspaces/ws-2", patch("b"))).toBe(200);
  expect(h.canceled.slice(2)).toEqual(["ws-2-first", "ws-2-second"]);
  expect(rules()).toEqual(["project"]);
});

test("only a manager of project access can limit a project team on one workspace", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  h.team("project-admins", { a: admin });
  h.team("workspace-admins", { "ws-1": admin });
  h.team("limited", { a: admin, "ws-1": { access: "write", "override-project": true } });
  const override = { access: "read", "override-project": true };
  // Managing team access on the project is enough. Project admin is not needed.
  h.team("access-managers", {
    a: { access: "custom", "project-access": { teams: "manage" } },
    "ws-1": admin,
  });
  h.team("target", {});
  const create = (author: string, attributes: object, team = "project-admins") =>
    h.request(
      "POST",
      "/api/v2/team-workspaces",
      {
        data: {
          attributes,
          relationships: {
            team: { data: { type: "teams", id: team } },
            workspace: { data: { type: "workspaces", id: "ws-1" } },
          },
        },
      },
      author,
    );
  const update = (author: string, id: string, attributes: object) =>
    h.request("PATCH", "/api/v2/team-workspaces/" + id, { data: { attributes } }, author);
  const id = () =>
    String(
      db
        .prepare(
          "SELECT id FROM team_grants WHERE team_id='project-admins' AND workspace_id='ws-1'",
        )
        .get()?.id,
    );
  expect(await create("workspace-admins", override)).toBe(403);
  // A direct grant that only adds rights is still theirs to give and change.
  expect(await create("workspace-admins", { access: "read" })).toBe(201);
  expect(await update("workspace-admins", id(), { "override-project": true })).toBe(403);
  // They cannot narrow an existing override either.
  expect(await update("workspace-admins", "limited:ws-1", { access: "read" })).toBe(403);
  expect(await update("project-admins", "limited:ws-1", { access: "read" })).toBe(200);
  expect(
    await h.request("DELETE", "/api/v2/team-workspaces/" + id(), undefined, "project-admins"),
  ).toBe(204);
  expect(await create("access-managers", override)).toBe(201);
  // Removing an override only needs admin on the workspace.
  expect(await update("workspace-admins", id(), { "override-project": false })).toBe(200);
  h.bootstrap("management");
  expect(await create("management", override, "target")).toBe(201);
});

test("a project grant never gives a right that its author lacks", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  const access = {
    access: "custom",
    "workspace-access": { runs: "read", variables: "none", "state-versions": "none" },
    "project-access": { teams: "manage" },
  };
  h.team("access", { a: access });
  h.team("limited", { a: admin, "ws-1": { access: "read", "override-project": true } });
  h.team("full", { a: admin });
  h.team("projects-flag", {}, { "manage-projects": true });
  h.team("existing", { a: admin });
  for (const id of ["t1", "t2", "t3", "t4"]) h.team(id, {});
  const create = (author: string | undefined, team: string, attributes: object) =>
    h.request(
      "POST",
      "/api/v2/team-projects",
      {
        data: {
          attributes,
          relationships: {
            team: { data: { type: "teams", id: team } },
            project: { data: { type: "projects", id: "a" } },
          },
        },
      },
      author,
    );
  const update = (author: string, grant: string, attributes: object) =>
    h.request("PATCH", "/api/v2/team-projects/" + grant, { data: { attributes } }, author);
  const stored = (id: string) =>
    JSON.parse(
      String(db.prepare("SELECT attributes FROM team_grants WHERE id=?").get(id)?.attributes),
    ).access;

  for (const level of ["admin", "maintain", "write", "read"]) {
    expect(await update("access", "access:a", { access: level }), level).toBe(403);
    expect(await create("access", "t1", { access: level }), level).toBe(403);
  }
  expect(stored("access:a")).toBe("custom");
  const custom = (project: object, workspace = {}) => ({
    access: "custom",
    "workspace-access": { ...access["workspace-access"], ...workspace },
    "project-access": project,
  });
  expect(await create("access", "t1", custom({ settings: "delete" }))).toBe(403);
  expect(await create("access", "t1", custom({ "variable-sets": "write" }))).toBe(403);
  expect(await create("access", "t1", custom({}, { create: true }))).toBe(403);
  // The grant would also reach the first workspace of an empty project.
  db.exec("UPDATE workspaces SET project_id='b'");
  expect(await create("access", "t1", { access: "write" })).toBe(403);
  db.exec("UPDATE workspaces SET project_id='a'");
  expect(await create("projects-flag", "projects-flag", admin)).toBe(403);
  // The author may pass on what they hold, and may reduce what others hold.
  expect(await create("access", "t1", access)).toBe(201);
  expect(await update("access", "existing:a", { access: "write" })).toBe(200);
  expect(await update("access", "existing:a", admin)).toBe(403);
  // An override on one workspace also limits what a project admin can give.
  expect(await create("limited", "t2", { access: "write" })).toBe(403);
  expect(await create("limited", "t2", { access: "read" })).toBe(201);
  expect(await create("full", "t3", admin)).toBe(201);
  expect(await create(undefined, "t4", admin)).toBe(201);
  h.team("t5", {});
  h.bootstrap("management");
  expect(await create("management", "t5", admin)).toBe(201);
});

test("nobody lifts their own limits through a project grant to one of their teams", async () => {
  using db = new DatabaseSync(":memory:");
  const h = host(db);
  h.team("managers", {}, { "manage-projects": true });
  h.team("readers", { a: { access: "read" } }, { "manage-projects": true });
  h.team("limited", { a: admin, "ws-1": { access: "read", "override-project": true } });
  h.team("second", {});
  h.team("third", { a: { access: "read" } });
  h.member("limited", "second", "third");
  const create = (author: string, team: string, attributes: object) =>
    h.request(
      "POST",
      "/api/v2/team-projects",
      {
        data: {
          attributes,
          relationships: {
            team: { data: { type: "teams", id: team } },
            project: { data: { type: "projects", id: "a" } },
          },
        },
      },
      author,
    );
  const raise = (author: string, team: string) =>
    h.request("PATCH", `/api/v2/team-projects/${team}:a`, { data: { attributes: admin } }, author);
  const grants = () => db.prepare("SELECT * FROM team_grants ORDER BY id").all();
  const before = grants();

  // The organization permission to manage projects does not give project admin.
  expect(await create("managers", "managers", admin)).toBe(403);
  expect(await raise("readers", "readers")).toBe(403);
  // An override limits a person through every team they belong to.
  expect(await create("member", "second", admin)).toBe(403);
  expect(await raise("member", "third")).toBe(403);
  expect(grants()).toEqual(before);
  // Without the override the same person may give the same grant.
  db.exec("DELETE FROM team_grants WHERE id='limited:ws-1'");
  expect(await create("member", "second", admin)).toBe(201);
});

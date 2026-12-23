import { agentLevels, agentPermissions } from "@terroir-infra/rbac";
import { expect, test, vi } from "vitest";
import { teamApi } from "../team-api.fixture";
import { registerAgents } from "./agents";
import { inviteMember, removeMember } from "./lifecycle";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

// Alex may approve runs in "own" and has no access to "prod".
function host() {
  const { call, db, env } = teamApi(registerAgents, { deployers: { own: { access: "write" } } });
  db.exec(`INSERT INTO users(id,email,subject) VALUES
    ('alex','alex@example.test','alex-sub'),('owner','owner@example.test','owner-sub')`);
  db.exec("INSERT INTO team_memberships VALUES('deployers','alex')");
  const calls = [
    {
      seq: 3,
      tool: "get_run",
      outcome: "ok",
      target: "run-aaaaaaaaaaaaaaaa",
      workspaceId: "ws-own",
    },
    { seq: 2, tool: "get_workspace", outcome: "refused", target: "acme", workspaceId: "ws-prod" },
    {
      seq: 1,
      tool: "webhook_added",
      outcome: "refused",
      target: "hooks.example.org",
      workspaceId: null,
    },
  ];
  const at = "2026-12-01T00:00:00.000Z";
  const audit = {
    agentsLastUsed: () => [
      { person: "alex", at },
      { person: "admin-user", at },
    ],
    agentActivity: (id: string) => ({ calls: id === "alex" ? calls : [], next: null }),
  };
  const webhooks = { list: (): object[] => [], remove: () => false };
  Object.assign(env, {
    AUDIT: { getByName: () => audit },
    AGENT_WEBHOOKS: { getByName: () => webhooks },
  });
  const api = async (user: string, method: string, path = "", data?: unknown) =>
    call("browser:" + user, method, "/api/internal/agents" + path, data);
  return { api, call, db, env, webhooks };
}

test("each level adds to the one before and none reaches state, outputs or settings", () => {
  const added = agentLevels.map((level, i) => {
    const before = i ? agentPermissions(agentLevels[i - 1]!) : [];
    expect(agentPermissions(level)).toEqual(expect.arrayContaining(before));
    return agentPermissions(level).filter((action) => !before.includes(action));
  });
  expect(added).toEqual([
    [],
    ["read", "runs:read", "plans:read", "variables:read"],
    ["plan", "queue"],
    ["apply"],
  ]);
});

test("an API token cannot change what agents may do", async () => {
  const { api, call } = host();
  for (const [method, path, data] of [
    ["GET", "", undefined],
    ["PUT", "", { enabled: true }],
    ["PUT", "/mine", { enabled: false }],
    ["PUT", "/rules/ws-own", { level: "approve" }],
    ["DELETE", "/rules/ws-own", undefined],
    ["GET", "/people", undefined],
    ["GET", "/activity", undefined],
    ["PUT", "/people/alex", { enabled: false }],
    ["DELETE", "/webhooks/sub-1", undefined],
    ["GET", "/webhook-hosts", undefined],
    ["PUT", "/webhook-hosts/hooks.example.org", undefined],
    ["DELETE", "/webhook-hosts/hooks.example.org", undefined],
  ] as const)
    expect(
      (await call("admin-user", method, "/api/internal/agents" + path, data)).status,
      method + path,
    ).toBe(403);
  expect((await api("alex", "GET")).data).toMatchObject({ enabled: false, blocked: false });
});

test("a person can still turn agents off while the webhooks cannot be read", async () => {
  const { api, webhooks } = host();
  vi.spyOn(console, "error").mockImplementation(() => {});
  webhooks.list = () => {
    throw new Error("Overloaded");
  };
  expect((await api("alex", "PUT", "/mine", { enabled: false })).status).toBe(204);
  expect((await api("alex", "GET")).data).toMatchObject({ off: true, webhooks: null });
  vi.restoreAllMocks();
});

test("neither a person nor an admin can turn agents back on that the other one turned off", async () => {
  const { api } = host();
  const state = async () => {
    const { off, blocked } = (await api("alex", "GET")).data;
    return { off, blocked };
  };
  await api("admin-user", "PUT", "/people/alex", { enabled: false });
  await api("alex", "PUT", "/mine", { enabled: false });
  await api("alex", "PUT", "/mine", { enabled: true });
  expect(await state()).toEqual({ off: false, blocked: true });
  await api("alex", "PUT", "/mine", { enabled: false });
  await api("admin-user", "PUT", "/people/alex", { enabled: true });
  expect(await state()).toEqual({ off: true, blocked: false });
});

test("a member cannot allow agents for the organization or manage someone else's", async () => {
  const { api } = host();
  expect((await api("alex", "GET")).data.enabled).toBe(false);
  expect((await api("alex", "PUT", "", { enabled: true })).status).toBe(403);
  expect((await api("alex", "GET", "/people")).status).toBe(403);
  expect((await api("alex", "PUT", "/people/owner", { enabled: false })).status).toBe(403);
  expect((await api("alex", "GET")).data.enabled).toBe(false);
  expect((await api("admin-user", "PUT", "", { enabled: true })).status).toBe(204);
  expect((await api("alex", "GET")).data.enabled).toBe(true);
});

test("agents get access only to what the person can see, and never to the workspace of Terroir", async () => {
  const { api, db } = host();
  db.exec("UPDATE workspaces SET name='platform-bootstrap' WHERE id='ws-prod'");
  const set = async (user: string, target: string, level: string) =>
    (await api(user, "PUT", "/rules/" + target, { level })).status;
  expect(await set("alex", "ws-prod", "view")).toBe(404);
  expect(await set("alex", "prj-p", "view")).toBe(404);
  expect(await set("owner", "ws-prod", "view")).toBe(422);
  db.exec("INSERT INTO projects(id,name) VALUES('prj-boot','platform-bootstrap')");
  expect(await set("owner", "prj-boot", "view")).toBe(422);
  expect(await set("alex", "ws-own", "admin")).toBe(422);
  expect(await set("alex", "ws-own", "approve")).toBe(204);
  expect(await set("alex", "ws-own", "view")).toBe(204);
  expect((await api("alex", "GET")).data.rules).toEqual([
    { target: "ws-own", level: "view", limit: "approve", cascades: false },
  ]);
});

test("a rule reports what its person may do in the workspaces that it covers", async () => {
  const { api, db } = host();
  db.exec("INSERT INTO projects(id,name) VALUES('prj-empty','empty')");
  db.exec(
    "INSERT INTO run_triggers(id,source,destination,created) VALUES('rt-1','ws-own','ws-prod','')",
  );
  const rules = async (user: string) =>
    Object.fromEntries(
      (await api(user, "GET")).data.rules.map((r: { target: string }) => [r.target, r]),
    );
  const set = (user: string, target: string, level: string) =>
    api(user, "PUT", "/rules/" + target, { level });
  await set("owner", "prj-p", "approve");
  await set("owner", "prj-empty", "approve");
  // Runs that the trigger starts wait for approval by default.
  expect((await rules("owner"))["prj-p"]).toMatchObject({ limit: "approve", cascades: false });
  db.exec(
    "UPDATE workspaces SET settings=json_set(settings,'$.autoApplyRunTrigger',json('true')) WHERE id='ws-prod'",
  );
  expect(await rules("owner")).toMatchObject({
    "prj-p": { limit: "approve", cascades: true },
    "prj-empty": { limit: "approve", cascades: false },
  });
  // No rule reaches the workspace that manages Terroir itself.
  db.exec("UPDATE workspaces SET name='platform-bootstrap' WHERE id='ws-own'");
  expect((await rules("owner"))["prj-p"]).toMatchObject({ limit: "approve", cascades: false });
  db.exec("UPDATE workspaces SET name='own' WHERE id='ws-own'");
  // The workspace with the trigger now has its own rule.
  await set("owner", "ws-own", "start");
  expect(await rules("owner")).toMatchObject({
    "prj-p": { limit: "approve", cascades: false },
    "ws-own": { limit: "approve", cascades: false },
  });
  await set("alex", "ws-own", "approve");
  expect((await rules("alex"))["ws-own"]).toMatchObject({ limit: "approve", cascades: true });
  for (const [grant, limit] of [
    [{ access: "plan" }, "start"],
    [{ access: "read" }, "view"],
  ] as const) {
    db.prepare("UPDATE team_grants SET attributes=?").run(JSON.stringify(grant));
    expect((await rules("alex"))["ws-own"]).toMatchObject({ limit, cascades: false });
  }
  db.exec("DELETE FROM team_grants");
  expect((await rules("alex"))["ws-own"]).toMatchObject({ limit: "none", cascades: false });
});

test("a rule for a project without a workspace in reach reports the rights in a new workspace", async () => {
  const { api, db } = host();
  db.exec("DELETE FROM team_grants");
  const limit = async () => {
    await api("alex", "PUT", "/rules/prj-p", { level: "approve" });
    return (await api("alex", "GET")).data.rules[0].limit;
  };
  const access = (rights: object) =>
    db
      .prepare("UPDATE teams SET attributes=json_set(attributes,'$.organization-access',json(?))")
      .run(JSON.stringify(rights));
  access({ "read-projects": true });
  expect(await limit()).toBe("none");
  db.exec("DELETE FROM workspaces");
  expect(await limit()).toBe("none");
  access({ "read-projects": true, "manage-workspaces": true });
  expect(await limit()).toBe("approve");
});

test("admins see every policy, and a rule is deleted only for its own person", async () => {
  const { api } = host();
  await api("alex", "PUT", "/rules/ws-own", { level: "approve" });
  await api("owner", "PUT", "/rules/ws-own", { level: "view" });
  await api("owner", "DELETE", "/rules/ws-own");
  await api("admin-user", "PUT", "/people/alex", { enabled: false });
  await api("owner", "PUT", "/mine", { enabled: false });
  // Also someone who set nothing up, but whose agent has tried to work.
  const { people } = (await api("admin-user", "GET", "/people")).data;
  expect(people.shift()).toMatchObject({ id: "admin-user", off: false, rules: [] });
  expect(people).toEqual([
    {
      id: "alex",
      email: "alex@example.test",
      off: false,
      blocked: true,
      lastUsed: "2026-12-01T00:00:00.000Z",
      rules: [{ target: "ws-own", level: "approve" }],
    },
    { id: "owner", email: "owner@example.test", off: true, blocked: false, rules: [] },
  ]);
});

test("activity is a person's own and names no workspace that is hidden from the person", async () => {
  const { api } = host();
  const activity = async (user: string) => (await api(user, "GET", "/activity")).data.calls;
  expect(await activity("alex")).toEqual([
    {
      seq: 3,
      tool: "get_run",
      outcome: "ok",
      runId: "run-aaaaaaaaaaaaaaaa",
      workspaceId: "ws-own",
    },
    { seq: 2, tool: "get_workspace", outcome: "refused" },
    { seq: 1, tool: "webhook_added", outcome: "refused", host: "hooks.example.org" },
  ]);
  expect(await activity("admin-user")).toEqual([]);
});

test("the page shows an address only if agents have a sign-in", async () => {
  const { api, env } = host();
  expect((await api("alex", "GET")).data.address).toBeNull();
  env.MCP_ACCESS_AUD = "agents";
  expect((await api("alex", "GET")).data.address).toBe("https://terroir.test/mcp");
});

test("a member who is removed and invited again starts without agent access", async () => {
  const { api, db } = host();
  await api("alex", "PUT", "/rules/ws-own", { level: "approve" });
  await api("alex", "PUT", "/mine", { enabled: false });
  for (const sql of removeMember) db.prepare(sql).run("alex");
  expect((await api("alex", "PUT", "/rules/ws-own", { level: "view" })).status).toBe(404);
  db.prepare(inviteMember).run("alex-again", "alex@example.test", 0);
  db.exec("INSERT INTO team_memberships VALUES('deployers','alex-again')");
  expect((await api("alex-again", "GET")).data).toMatchObject({ off: false, rules: [] });
});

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
  const { call, db } = teamApi(registerAgents, { deployers: { own: { access: "write" } } });
  db.exec(`INSERT INTO users(id,email,subject) VALUES
    ('alex','alex@example.test','alex-sub'),('owner','owner@example.test','owner-sub')`);
  db.exec("INSERT INTO team_memberships VALUES('deployers','alex')");
  const api = async (user: string, method: string, path = "", data?: unknown) =>
    call("browser:" + user, method, "/api/internal/agents" + path, data);
  return { api, db };
}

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
  expect(await set("alex", "ws-own", "admin")).toBe(422);
  expect(await set("alex", "ws-own", "approve")).toBe(204);
  expect(await set("alex", "ws-own", "view")).toBe(204);
  expect((await api("alex", "GET")).data.rules).toEqual([
    { target: "ws-own", level: "view", limit: "approve", cascades: false },
  ]);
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

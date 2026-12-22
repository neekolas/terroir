import { expect, test, vi } from "vitest";
import { teamApi } from "../team-api.fixture";
import { registerVariables } from "../variables";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

// Editors can change variable sets, and plan in their own workspace only.
const host = () =>
  teamApi(registerVariables, {
    admins: { project: { access: "admin" } },
    editors: {
      project: { access: "custom", "project-access": { "variable-sets": "write" } },
      prod: { access: "custom", runs: "read", variables: "write" },
      own: { access: "write" },
    },
  }).call;

const variable = (attributes: object) => ({ type: "vars", attributes });
const secret = { key: "TOKEN", category: "env", value: "hidden", sensitive: true };

test("a stored secret cannot be redirected to another input without supplying it again", async () => {
  const call = host();
  const vars = "/workspaces/ws-own/vars";
  const { id } = (await call("editors", "POST", vars, variable(secret))).data;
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
    return "/varsets/" + set.data.id;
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

test("a team cannot change a workspace that limits it through the project's variable sets", async () => {
  const limited = {
    project: { access: "admin" },
    prod: { access: "read", "override-project": true },
  };
  const { call } = teamApi(registerVariables, {
    admins: { project: { access: "admin" } },
    limited,
  });
  const project = [{ type: "projects", id: "prj-p" }];
  const create = (caller: string, name: string, projects: object[]) =>
    call(caller, "POST", "/organizations/acme/varsets", {
      type: "varsets",
      attributes: { name, priority: true },
      relationships: { parent: { data: project[0] }, projects: { data: projects } },
    });
  const input = variable({ key: "region", category: "terraform", value: "eu" });
  const vars = "/relationships/vars";
  expect((await create("limited", "direct", project)).status).toBe(403);
  const own = "/varsets/" + (await create("limited", "own", [])).data.id;
  expect((await call("limited", "POST", own + vars, input)).status).toBe(201);
  const attach = "/relationships/projects";
  expect((await call("limited", "POST", own + attach, project)).status).toBe(403);
  expect((await call("admins", "POST", own + attach, project)).status).toBe(204);

  // The set now reaches production, so every change to it is refused.
  expect((await call("limited", "POST", own + vars, input)).status).toBe(403);
  const rename = { type: "varsets", attributes: { priority: false } };
  expect((await call("limited", "PATCH", own, rename)).status).toBe(403);
  expect((await call("limited", "DELETE", own + attach, project)).status).toBe(403);
  expect((await call("limited", "DELETE", own)).status).toBe(403);

  // Without the project it reaches only a workspace where the team has rights.
  expect((await call("admins", "DELETE", own + attach, project)).status).toBe(204);
  const workspace = [{ type: "workspaces", id: "ws-own" }];
  const path = own + "/relationships/workspaces";
  expect((await call("limited", "POST", path, workspace)).status).toBe(204);
  expect((await call("limited", "PATCH", own, rename)).status).toBe(200);
});

test("every workspace that a variable set reaches counts, before and after a change", async () => {
  const sets = { access: "custom", "project-access": { "variable-sets": "write" } };
  const { call, db } = teamApi(registerVariables, {
    admins: { project: { access: "admin" } },
    editors: { project: sets, own: { access: "write" }, prod: { access: "write" } },
    limited: {
      project: { access: "admin" },
      prod: { access: "read", "override-project": true },
    },
    managers: {},
  });
  const manage = (flags: object) =>
    db
      .prepare("UPDATE teams SET attributes=? WHERE id='managers'")
      .run(JSON.stringify({ "organization-access": flags }));
  manage({ "manage-projects": true });
  // Sets never reach this workspace through its project.
  db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
    SELECT 'ws-boot','platform-bootstrap',project_id,settings FROM workspaces WHERE id='ws-own'`);
  const project = [{ type: "projects", id: "prj-p" }];
  const workspaces = (...names: string[]) =>
    names.map((name) => ({ type: "workspaces", id: "ws-" + name }));
  const set = (relationships: object) => ({ type: "varsets", attributes: {}, relationships });
  const create = (caller: string, name: string, relationships: object) =>
    call(caller, "POST", "/organizations/acme/varsets", {
      type: "varsets",
      attributes: { name },
      relationships: { parent: { data: project[0] }, ...relationships },
    });
  const input = variable({ key: "region", category: "terraform", value: "eu" });
  const add = async (caller: string, path: string, key: string) => {
    const attributes = { ...input.attributes, key };
    return (await call(caller, "POST", path + "/relationships/vars", variable(attributes))).status;
  };
  const patch = async (caller: string, path: string, relationships: object) =>
    (await call(caller, "PATCH", path, set(relationships))).status;

  // A direct attachment counts, and so do both sides of a replacement.
  const path = "/varsets/" + (await create("admins", "direct", {})).data.id;
  expect(await patch("limited", path, { workspaces: { data: workspaces("prod") } })).toBe(403);
  expect(await patch("admins", path, { workspaces: { data: workspaces("prod") } })).toBe(200);
  expect(await add("limited", path, "a")).toBe(403);
  expect(await patch("limited", path, { workspaces: { data: [] } })).toBe(403);
  expect(await add("editors", path, "a")).toBe(201);

  // A project attachment also reaches workspaces that are created later.
  const shared = "/varsets/" + (await create("admins", "shared", {})).data.id;
  const attached = { projects: { data: project } };
  expect(await patch("limited", shared, attached)).toBe(403);
  expect(await patch("admins", shared, attached)).toBe(200);
  expect(await patch("limited", shared, { projects: { data: [] } })).toBe(403);
  expect(await add("editors", shared, "a")).toBe(403);
  db.exec("DELETE FROM workspaces WHERE id IN ('ws-own','ws-prod')");
  expect(await add("editors", shared, "a")).toBe(403);
  expect(await add("managers", shared, "a")).toBe(403);
  expect((await create("managers", "planted", attached)).status).toBe(403);
  expect(await add("admins", shared, "a")).toBe(201);
  manage({ "manage-projects": true, "manage-workspaces": true });
  expect(await add("managers", shared, "b")).toBe(201);
});

// Environment variables can redirect a provider or start a program, so they
// must not give a variable editor what only plan code may do.
test("an environment variable needs the right to plan wherever it arrives", async () => {
  const project = { access: "custom", "project-access": { "variable-sets": "write" } };
  const edit = { access: "custom", runs: "read", variables: "write" };
  const { call } = teamApi(registerVariables, {
    admins: { project: { access: "admin" } },
    editors: { project, prod: edit, own: { ...edit, runs: "plan" } },
  });
  const status = async (...args: Parameters<typeof call>) => (await call(...args)).status;
  const env = (key: string) => variable({ key, category: "env", value: "x" });
  const input = (key: string) => variable({ key, category: "terraform", value: "x" });

  const prod = "/workspaces/ws-prod/vars";
  expect(await status("editors", "POST", prod, env("A"))).toBe(403);
  expect(await status("editors", "POST", "/workspaces/ws-own/vars", env("A"))).toBe(201);
  const saved = `${prod}/${(await call("editors", "POST", prod, input("a"))).data.id}`;
  expect(await status("editors", "PATCH", saved, variable({ category: "env" }))).toBe(403);
  const { id } = (await call("admins", "POST", prod, env("A"))).data;
  const shadow = `${prod}/${id}`;
  expect(await status("editors", "PATCH", shadow, variable({ value: "y" }))).toBe(403);

  const workspace = (name: string) => [{ type: "workspaces", id: "ws-" + name }];
  const create = (caller: string, name: string, data: object[]) =>
    call(caller, "POST", "/organizations/acme/varsets", {
      type: "varsets",
      attributes: { name },
      relationships: {
        parent: { data: { type: "projects", id: "prj-p" } },
        workspaces: { data },
      },
    });
  expect((await create("editors", "new", workspace("prod"))).status).toBe(403);
  const set = "/varsets/" + (await create("editors", "set", workspace("own"))).data.id;
  const vars = set + "/relationships/vars";
  const attach = set + "/relationships/workspaces";
  expect(await status("editors", "POST", vars, env("A"))).toBe(201);
  expect(await status("editors", "POST", attach, workspace("prod"))).toBe(403);
  expect(await status("admins", "POST", attach, workspace("prod"))).toBe(204);
  expect(await status("editors", "POST", vars, env("B"))).toBe(403);
  expect(await status("editors", "POST", vars, input("b"))).toBe(201);

  // Each of these would change which stored value production gets.
  const description = { type: "varsets", attributes: { description: "d" } };
  expect(await status("editors", "PATCH", set, description)).toBe(200);
  const priority = { type: "varsets", attributes: { priority: true } };
  expect(await status("editors", "PATCH", set, priority)).toBe(403);
  expect(await status("editors", "PATCH", shadow, variable({ category: "terraform" }))).toBe(403);
  expect(await status("editors", "DELETE", shadow)).toBe(403);
  expect(await status("editors", "DELETE", attach, workspace("prod"))).toBe(403);
  expect(await status("editors", "DELETE", set)).toBe(403);
});

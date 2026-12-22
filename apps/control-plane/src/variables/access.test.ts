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

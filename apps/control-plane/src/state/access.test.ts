import { expect, test, vi } from "vitest";
import { teamApi } from "../team-api.fixture";
import type { Principal } from "../platform";
import { stillAuthorized } from "./uploads";
import type { Ticket } from "./snapshot";
import { registerState } from "../state";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

test("state is written by hand only by organization admins, or by people who may apply locally", async () => {
  const id = "sv-ws-own-" + "a".repeat(16);
  let actor: Principal | undefined;
  const events: string[] = [];
  const custom = { access: "custom", "state-versions": "write", "workspace-locking": true };
  const { call, db, env } = teamApi(
    registerState,
    {
      admins: { project: { access: "admin" } },
      writers: { own: { access: "write" } },
      keepers: { own: { ...custom, runs: "plan" } },
    },
    {
      lockGeneration: () => "lock",
      reserve: (request: { actor: Principal }) => {
        actor = request.actor;
        return { id, serial: 1, lineage: null, expires: Date.now() + 60_000 };
      },
      unlock: () => events.push("unlock"),
      cancelUpload: (ticket: string, by: Principal) => events.push(`${ticket} ${by.id}`),
      ticket: () => ({ id, actor, expires: Date.now() + 60_000 }),
    },
  );
  const push = (caller: string) =>
    call(caller, "POST", "/workspaces/ws-own/state-versions", {
      attributes: { serial: 1, md5: "0".repeat(32) },
    });
  const callers = ["organization", "admin-user", "admins", "writers", "keepers"];
  const statuses = async () => {
    const results = [];
    for (const caller of callers) results.push((await push(caller)).status);
    return results;
  };
  const mode = db.prepare("UPDATE organization_settings SET execution_mode=?");
  expect(await statuses()).toEqual([201, 201, 403, 403, 403]);
  // The lock stays, because a local apply may already have changed resources.
  expect(events).toEqual([]);
  mode.run("local");
  expect(await statuses()).toEqual([201, 201, 201, 201, 403]);
  expect(events).toEqual([]);

  // An upload link from local execution stops working in remote execution.
  const { data } = await push("writers");
  const ticket = { workspaceId: "ws-own", actor } as Ticket;
  expect(await stillAuthorized(env, ticket)).toBe(true);
  mode.run("remote");
  expect(await stillAuthorized(env, ticket)).toBe(false);
  const url = data.attributes["hosted-state-upload-url"];
  expect((await call("writers", "PUT", url, "{}")).status).toBe(403);
  expect(events).toEqual([id + " writers"]);
});

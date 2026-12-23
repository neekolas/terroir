import { expect, test } from "vitest";
import { access, accessIds } from "./provision-access.ts";
import type { Cloudflare } from "./provision-api.ts";
import type { Installation } from "./scaffold.ts";

type Item = {
  [key: string]: unknown;
  domain: string;
  aud: string;
  policies: { id: string }[];
  oauth_configuration?: {
    enabled: boolean;
    dynamic_client_registration: { allowed_uris: string[] };
  };
};
const hex = (n: number, size = 32) => n.toString(16).padStart(size, "0");
const config = { prefix: "tf", hostname: "tf.example.org", owner: "owner@example.org" };
const cloud = { account: hex(1), idp: hex(2) };

function account() {
  const apps: Item[] = [];
  const policies: Item[] = [];
  const records = new Map<string, string>();
  let next = 100;
  const api = {
    list: async (path: string) => (path.endsWith("/apps") ? apps : policies),
    call: async (path: string, _method: string, body: Item) => {
      const list = path.endsWith("/apps") ? apps : policies;
      list.push({ ...body, id: hex(++next), aud: hex(next, 64) });
      return { result: list.at(-1) };
    },
  };
  const log = {
    get: (key: string) => records.get(key),
    put: async (key: string, value: string) => void records.set(key, value),
  };
  return {
    apps,
    records,
    agents: () => apps.find((a) => a.domain === "tf.example.org/mcp")!,
    ids: () => accessIds(log),
    access: (create = false) =>
      access(api as unknown as Cloudflare, config as Installation, cloud as never, log, create),
  };
}

test("agents sign in as the members do, with an audience of their own", async () => {
  const a = account();
  await a.access(true);
  const console = a.apps.find((app) => app.domain === "tf.example.org")!;
  const agents = a.agents();
  expect(agents.policies).toEqual(console.policies);
  expect(agents.allowed_idps).toEqual([cloud.idp]);
  expect(agents.oauth_configuration!.enabled).toBe(true);
  expect(a.apps.filter((app) => app.oauth_configuration)).toEqual([agents]);
  expect([a.records.get("aud"), a.records.get("mcpAud")]).toEqual([console.aud, agents.aud]);

  a.records.set("domain", "live");
  await a.access();
  // An operator may admit a hosted agent, but not other people.
  const { dynamic_client_registration } = agents.oauth_configuration!;
  dynamic_client_registration.allowed_uris.push("https://agent.example.com/callback");
  await a.access();
  for (const change of [
    { policies: [a.apps.find((app) => app.domain.endsWith("/signed/*"))!.policies[0]] },
    { policies: [...agents.policies, { id: hex(9) }] },
    { allowed_idps: [cloud.idp, hex(3)] },
    { aud: hex(9, 64) },
  ]) {
    const index = a.apps.indexOf(agents);
    a.apps[index] = { ...agents, ...change };
    await expect(a.access(), JSON.stringify(change)).rejects.toThrow("changed or missing");
    a.apps[index] = agents;
  }
});

test("an upgrade adds the agent sign-in to an older installation, and nothing else", async () => {
  const a = account();
  await a.access(true);
  a.records.set("domain", "live");
  const before = a.ids();
  a.apps.splice(a.apps.indexOf(a.agents()), 1);
  a.records.delete("app/mcp");
  a.records.delete("mcpAud");

  await a.access();
  expect(a.ids()).toEqual(before.filter((line) => !line.startsWith("app/mcp ")));
  await a.access(true);
  expect(a.records.get("mcpAud")).toBe(a.agents().aud);
  expect(a.ids()).toHaveLength(before.length);
  const count = a.apps.length;
  await a.access(true);
  expect(a.apps).toHaveLength(count);

  a.records.delete("app/signed/*");
  a.apps.splice(
    a.apps.findIndex((app) => app.domain.endsWith("/signed/*")),
    1,
  );
  await expect(a.access(true)).rejects.toThrow("Missing application receipt");
});

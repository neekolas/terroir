import { expect, test, vi } from "vitest";
import { access, discover, inspectLogin } from "./provision-access.ts";
import { cloudflare, type Cloudflare } from "./provision-api.ts";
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

function account(mfa?: Installation["mfa"]) {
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
    forget: async (...keys: string[]) => keys.forEach((key) => records.delete(key)),
  };
  return {
    apps,
    policies,
    records,
    agents: () => apps.find((a) => a.domain === "tf.example.org/mcp")!,
    access: (create = false) =>
      access(
        api as unknown as Cloudflare,
        { ...config, mfa } as Installation,
        cloud as never,
        log,
        create,
      ),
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

test("an installation that requires MFA accepts only providers that report it", async () => {
  const pin = { type: "onetimepin", id: hex(5), name: "" };
  const github = { type: "github", id: hex(6), name: "GitHub" };
  const choose = async (
    providers: object[],
    mfa?: Installation["mfa"],
    idp?: string,
    pinned?: string,
  ) => {
    const lists: Record<string, object[]> = {
      zones: [{ name: "example.org", id: hex(3), account: { id: cloud.account } }],
      identity_providers: providers,
      stores: [],
    };
    const api = {
      list: async (path: string) => lists[path.split("?")[0]!.split("/").at(-1)!],
      call: async () => ({ result: { auth_domain: "acme.cloudflareaccess.com" } }),
    };
    const input = { ...config, mfa, idp: pinned } as Installation;
    return (await discover(api as unknown as Cloudflare, input, { idp })).cloud.idp;
  };
  const cloudflare = { type: "cloudflare", id: hex(7), name: "Cloudflare" };
  const okta = { type: "okta", id: hex(8), name: "Okta" };
  for (const mfa of [undefined, "required"] as const) {
    for (const provider of [pin, github, cloudflare]) {
      await expect(choose([provider, okta], mfa, undefined, provider.id)).rejects.toThrow(
        "pinned provider",
      );
      await expect(choose([provider], mfa)).rejects.toThrow('set "mfa" to "optional"');
      await expect(choose([provider, okta], mfa, provider.id)).rejects.toThrow("reports it");
    }
    expect(await choose([pin, github, cloudflare, okta], mfa)).toBe(okta.id);
  }
  expect(await choose([pin], "optional")).toBe(pin.id);
  // Codes are used beside another provider only if the operator selects them.
  expect(await choose([pin, cloudflare], "optional")).toBe(cloudflare.id);
  expect(await choose([pin, cloudflare], "optional", pin.id)).toBe(pin.id);
  await expect(choose([cloudflare, github], "optional")).rejects.toThrow("Choose --idp ID");
});

test("an installed policy must match the MFA setting", async () => {
  const mfa = [{ auth_method: { auth_method: "mfa" } }];
  for (const [setting, require, other] of [
    [undefined, mfa, []],
    ["optional", [], mfa],
  ] as const) {
    const a = account(setting);
    await a.access(true);
    const members = a.policies.find((p) => p.decision === "allow")!;
    expect(members.require).toEqual(require);
    a.records.set("domain", "live");
    await a.access();
    members.require = other;
    await expect(a.access()).rejects.toThrow('does not match "mfa"');
  }
});

// A project must use the reviewed provider, even if the account later adds
// another one. Its credentials and shared MFA settings stay out of CLI output.
test("login discovery is read-only and deployment pins the selected account and provider", async ({
  onTestFinished,
}) => {
  const idp = "11111111-2222-3333-4444-555555555555";
  const team = "acme.cloudflareaccess.com";
  const account = cloud.account;
  const input = {
    ...config,
    idp,
    mfa: "optional",
    workersDevAccount: account,
    hostname: "tf-control-plane.acme.workers.dev",
  } as Installation;
  const google = { id: idp, type: "google-apps", config: { client_secret: "private" } };
  const oidc = { id: hex(4), type: "oidc" };
  const pin = { id: hex(5), type: "onetimepin" };
  const api = cloudflare("synthetic");
  const base = "/client/v4/accounts/" + account;
  const ok = (result: unknown) => Response.json({ success: true, result });
  let org: unknown = { auth_domain: team, mfa_config: { mfa_disabled: false } };
  const providers = [pin, google];
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (init.method !== "GET") throw Error("Unexpected write");
    if (path === base + "/access/organizations") return org instanceof Response ? org : ok(org);
    if (path === base + "/access/identity_providers") return ok(providers);
    if (path === base + "/workers/subdomain") return ok({ subdomain: "acme" });
    if (path === base + "/secrets_store/stores") return ok([]);
    throw Error("Unexpected access");
  });
  expect(await inspectLogin(api, account)).toEqual({ account, team, idp, type: google.type });
  providers.push(oidc);
  await expect(inspectLogin(api, account)).rejects.toThrow(
    "Choose --idp ID from " + idp + " (google-apps), " + oidc.id + " (oidc).",
  );
  await expect(inspectLogin(api, account, hex(6))).rejects.toThrow("unavailable");
  await expect(discover(api, input, { idp: oidc.id })).rejects.toThrow("conflicts");
  await expect(discover(api, input, { account: hex(6) })).rejects.toThrow("conflicts");
  const selected = await discover(api, input, {});
  expect(selected.cloud.idp).toBe(idp);
  expect(selected.login).toEqual({ account, team, idp, type: google.type });
  expect(JSON.stringify(selected)).not.toContain("private");
  for (const [status, reason] of [
    [403, "token scope"],
    [404, "organization not found"],
  ] as const) {
    org = new Response("private", { status });
    await expect(inspectLogin(api, account)).rejects.toThrow(reason);
  }
  org = null;
  await expect(inspectLogin(api, account)).rejects.toThrow("Zero Trust is required");
});

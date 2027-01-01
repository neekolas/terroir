import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { probe, Halt } from "./probes.ts";
import { journal } from "./provision-api.ts";
import { addAgentSignIn, deploymentBindings, provision, teardownPlan } from "./provision.ts";
import type { Installation } from "./scaffold.ts";
import { digest } from "./upgrade-api.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
vi.mock("./vault.ts", () => ({
  checkVault: async () => {},
  provisionVault: async () => ({ fingerprint: hex(6, 64), pqName: "x", hmacName: "x" }),
}));
vi.mock("./scaffold.ts", () => ({ writeInstallation: () => {} }));
afterEach(() => vi.unstubAllGlobals());

// A second agent can have an old review open when the first one finishes
// creating resources. A lock alone cannot make that stale review current.
test("only one installer can commit a resource against a reviewed journal", async () => {
  const db = new DatabaseSync(":memory:");
  const query = async (sql: string, ...params: string[]) =>
    db.prepare(sql).all(...params) as Record<string, string>[];
  try {
    const first = await journal(query, "a", true);
    const second = await journal(query, "a");
    await first.lease();
    await expect(second.lease()).rejects.toThrow("Another install");
    await first.put("store", "original");
    await first.release();
    await expect(second.lease()).rejects.toThrow("reviewed resources changed");
    await expect(journal(query, "different installation")).rejects.toThrow("identity changed");
    const fresh = await journal(query, "a");
    expect(fresh.snapshot).not.toBe(second.snapshot);
    expect(fresh.get("store")).toBe("original");
    await fresh.lease();
    await expect(fresh.put("store", "replacement")).rejects.toThrow("record changed");
    // Simulate a process dying and a new agent resuming from its receipt.
    db.exec("UPDATE terroir_installation SET expires = 0 WHERE key='lease'");
    const resumed = await journal(query, "a");
    await resumed.lease();
    await expect(fresh.put("domain", "stale")).rejects.toThrow("Lost the installation lease");
    await expect(fresh.forget("store")).rejects.toThrow("Lost the installation lease");
    await fresh.release();
    await resumed.put("domain", "live");
    expect((await journal(query, "a")).get("domain")).toBe("live");
  } finally {
    db.close();
  }
});

type Item = { id: string; aud: string; domain?: string; [key: string]: unknown };
type Body = { sql: string; params: string[] } & Record<string, unknown>;
const hex = (n: number, size = 32) => n.toString(16).padStart(size, "0");

// A protected installation as an anonymous visitor sees it.
function visit(path: string, team: string) {
  if (path === "/.well-known/terraform.json")
    return Response.json({
      "tfe.v2": "/api/v2/",
      "login.v1": { authz: "/oauth/authorize", token: "/oauth/token" },
    });
  if (path === "/api/v2/ping")
    return new Response(null, { status: 204, headers: { "TFP-API-Version": "2.7" } });
  if (path === "/api/v2/account/details")
    return Response.json({ errors: [{ status: "401" }] }, { status: 401 });
  return new Response(null, { status: 302, headers: { Location: `https://${team}/` } });
}

// A Cloudflare account with an installation from before agents.
function installation(workersDev = false) {
  const db = new DatabaseSync(":memory:");
  const uuid = "00000000-0000-4000-8000-000000000001";
  const host = workersDev ? "tf-control-plane.acme.workers.dev" : "tf.example.org";
  let subdomain = "acme";
  const [account, zone, idp, store] = [1, 2, 3, 4].map((n) => hex(n));
  // Cloudflare gives custom domains a longer ID than everything else.
  const domain = workersDev ? host : hex(5, 40);
  let attached = true;
  let visitor = (path: string) => visit(path, team);
  const team = "acme.cloudflareaccess.com";
  const fingerprint = hex(6, 64);
  const config: Installation = {
    id: "install-1",
    prefix: "tf",
    hostname: host,
    organization: "acme",
    owner: "owner@example.org",
    recovery: "cloudflare-only",
    workersDevAccount: workersDev ? account : undefined,
    cloud: {
      account,
      zone: workersDev ? undefined : zone,
      team,
      idp,
      store,
      db: uuid,
      fingerprint,
      deployed: true,
    },
  };
  const { id, prefix, organization, owner, recovery } = config;
  const identity = [id, prefix, host, organization, owner, recovery, null, null, null];
  db.exec(
    "CREATE TABLE terroir_installation (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)",
  );
  const record = (key: string, value: string) =>
    db.prepare("INSERT INTO terroir_installation(key,value) VALUES(?,?)").run(key, value);
  record("identity", digest(JSON.stringify([...identity, account, config.cloud!.zone, team, idp])));
  let n = 100;
  const add = (list: Item[], body: object) => {
    list.push({ ...body, id: hex(++n), aud: hex(n, 64) });
    return list.at(-1)!;
  };
  const apps: Item[] = [];
  const policies: Item[] = [];
  const policy = (kind: string, decision: string, include: object, require: object[]) => {
    const { id } = add(policies, { name: "tf " + kind, decision, include: [include], require });
    record("policy-" + kind, id);
    return { policies: [{ id }] };
  };
  const mfa = { auth_method: { auth_method: "mfa" } };
  const members = policy("members", "allow", { email: { email: owner } }, [mfa]);
  const machine = policy("machine", "bypass", { everyone: {} }, []);
  const people = { ...members, allowed_idps: [idp], http_only_cookie_attribute: true };
  const type = "self_hosted";
  const console = add(apps, { name: "tf console", type, domain: host, ...people });
  record("app", console.id);
  record("aud", console.aud);
  for (const path of [
    "/.well-known/terraform.json",
    "/oauth/token",
    "/api/v2/*",
    "/api/v1/admin/*",
    "/api/v1/ci/token-exchange",
    "/signed/*",
    "/internal/tf-http-backend/*",
    "/internal/tf-credentials/*",
    "/internal/executor/*",
  ])
    record(
      "app" + path,
      add(apps, { name: "tf " + path, type, domain: host + path, ...machine }).id,
    );
  const created = "2026-01-01T00:00:00.000Z";
  const buckets = ["state", "artifacts", "audit"].map((s) => "tf-" + s);
  for (const bucket of buckets) record(bucket, created);
  record("store", store);
  record("vaultFingerprint", fingerprint);
  for (const key of ["pqName", "hmacName", "deploying", "workers", "release"]) record(key, "x");
  record("attaching", host);
  record("domain", domain);

  let broken = "";
  const answers: [string, (method: string, body: Body, path: string) => unknown][] = [
    [
      "/query",
      (_, { sql, params }) => {
        if (broken && params[0] === broken) throw new Error("Lost connection");
        return [{ success: true, results: db.prepare(sql).all(...params) }];
      },
    ],
    ["/workers/subdomain", () => ({ subdomain })],
    [
      "/workers/scripts/tf-control-plane/settings",
      () => ({ bindings: [{ name: "TERROIR_INSTALL_ID", type: "plain_text", text: id }] }),
    ],
    [
      "/workers/scripts/tf-control-plane/subdomain",
      (method, body) => {
        if (
          method === "POST" &&
          body.previews_enabled === false &&
          typeof body.enabled === "boolean"
        )
          attached = body.enabled;
        return { enabled: attached, previews_enabled: false };
      },
    ],
    ["/zones", () => [{ name: "example.org", id: zone, account: { id: account } }]],
    ["/access/organizations", () => ({ auth_domain: team })],
    ["/access/identity_providers", () => [{ id: idp, name: "idp", type: "okta" }]],
    ["/secrets_store/stores", () => [{ id: store, name: "s" }]],
    ["/d1/database", () => [{ name: "tf-directory", uuid }]],
    [
      "/workers/domains",
      (method) => {
        const it = { hostname: host, id: domain, service: "tf-control-plane", zone_id: zone };
        if (method === "PUT") attached = true;
        return method === "PUT" ? it : attached ? [it] : [];
      },
    ],
    [
      "/workers/domains/" + domain,
      (method) => {
        if (method === "DELETE") attached = false;
        return new Response(null, { status: 204 });
      },
    ],
    ["/dns_records", () => []],
    ["/workers/routes", () => []],
    ["/r2/buckets", () => ({ buckets: buckets.map((name) => ({ name, creation_date: created })) })],
    ["/access/policies", () => policies],
    ["/access/apps", (method, body) => (method === "POST" ? add(apps, body) : apps)],
    ...["tf-control-plane", "tf-oidc-gateway"].map((name): (typeof answers)[number] => [
      "/workers/workers/" + name,
      () => ({
        name,
        deployed_on: created,
        subdomain: {
          enabled: workersDev && name === "tf-control-plane" && attached,
          previews_enabled: false,
        },
        references: {
          domains:
            !workersDev && name === "tf-control-plane" && attached ? [{ hostname: host }] : [],
        },
      }),
    ]),
  ];
  vi.stubGlobal("fetch", async (url: string, { method = "GET", body }: RequestInit = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === host) return visitor(pathname);
    if (workersDev && (pathname.includes("/zones") || pathname.includes("/workers/domains")))
      return new Response(null, { status: 403 });
    const answer = answers.find(([path]) => pathname.endsWith(path));
    if (!answer) throw new Error("Unexpected request " + pathname);
    const result = answer[1](method, JSON.parse(String(body ?? "{}")), pathname);
    return result instanceof Response ? result : Response.json({ success: true, result });
  });
  return {
    config,
    beforeDeployment() {
      attached = false;
      config.cloud!.deployed = false;
      db.exec("DELETE FROM terroir_installation WHERE key IN ('workers','domain','attaching')");
      db.prepare("UPDATE terroir_installation SET value=? WHERE key='deploying'").run(id);
      record("maxBodyBytes", String(config.maxBodyBytes));
    },
    // Everything is deployed, but the hostname is not attached yet.
    async expose(answer: (path: string, usual: Response) => Response, interrupted = false) {
      db.exec("DELETE FROM terroir_installation WHERE key='domain'");
      attached = interrupted;
      if (!interrupted) db.exec("DELETE FROM terroir_installation WHERE key='attaching'");
      visitor = (path) => answer(path, visit(path, team));
      const { deployed: _, ...cloud } = config.cloud!;
      const options = { dryRun: false, releaseDigest: "x", confirm: async () => {} };
      const fresh = { ...config, cloud };
      return provision("", fresh, "token", { ...options, deploy: async () => {} }).then(
        () => ({ attached, error: "" }),
        (e: Error) => ({ attached, error: e.message }),
      );
    },
    apps,
    rename: () => {
      subdomain = "other";
    },
    inventory: () => teardownPlan(config, "token"),
    agents: () => apps.filter((app) => app.domain === host + "/mcp"),
    stopAt: (key: string) => (broken = key),
    lock() {
      db.exec("INSERT INTO terroir_installation VALUES('lease','other',unixepoch()+1800)");
      return () => db.exec("DELETE FROM terroir_installation WHERE key='lease'");
    },
    bindings: () => deploymentBindings(config, "token"),
    upgrade: () => addAgentSignIn(config, "token", () => {}),
    teardown: async () =>
      (await teardownPlan(config, "token")).filter((s) => s.startsWith("app/mcp")),
  };
}

test("the installation preview and deployment agree on the verified request limit", async () => {
  const a = installation();
  a.config.maxBodyBytes = 134_217_728;
  a.config.verifiedBodyLimitBytes = 200_000_000;
  a.beforeDeployment();
  let deployed: string | undefined;
  const run = (dryRun: boolean) =>
    provision("", a.config, "token", {
      dryRun,
      releaseDigest: "x",
      confirm: async () => {},
      deploy: async (env) => {
        deployed = env.MAX_BODY_BYTES;
      },
    });
  const review = await run(true);
  expect(review.join(" ")).toMatch(/134217728.*200000000/);
  expect(deployed).toBeUndefined();
  expect(await run(false)).toEqual(review);
  expect(deployed).toBe("134217728");
});

test("only a new deployment can change the request limit", async () => {
  const a = installation();
  expect((await a.bindings()).MAX_BODY_BYTES).toBeUndefined();
  a.config.maxBodyBytes = 134_217_728;
  a.config.verifiedBodyLimitBytes = 200_000_000;
  expect((await a.bindings()).MAX_BODY_BYTES).toBe("134217728");
  expect((await a.upgrade()).MAX_BODY_BYTES).toBe("134217728");
  // The earlier installation published the default Worker before it stopped.
  const result = await a.expose((_, response) => response);
  expect(result.attached).toBe(false);
  expect(result.error).toContain("Restore the original request limit");
});

test("an upgrade adds one sign-in for agents, also after it was interrupted or someone deleted it", async () => {
  const a = installation();
  // Other commands leave the account alone. An older release may still resume.
  expect((await a.bindings()).MCP_ACCESS_AUD).toBeUndefined();
  expect(await a.teardown()).toEqual([]);
  expect(a.agents()).toEqual([]);

  a.stopAt("mcpAud");
  await expect(a.upgrade()).rejects.toThrow(Halt);
  a.stopAt("");
  const added = await a.upgrade();
  const [app] = a.agents();
  expect(added.MCP_ACCESS_AUD).toBe(app!.aud);
  expect(added.ACCESS_AUD).not.toBe(app!.aud);
  // Until an operator adds an address, only agents on the own computer can sign in.
  expect(app).toMatchObject({
    oauth_configuration: {
      dynamic_client_registration: { allow_any_on_loopback: true, allowed_uris: [] },
      grant: { access_token_lifetime: "15m", session_duration: "8760h" },
    },
  });
  // Another command holds the installation. There is nothing to add, so go on.
  const free = a.lock();
  await a.upgrade();
  free();
  expect(a.agents()).toEqual([app]);
  expect(await a.bindings()).toEqual(added);
  expect(await a.teardown()).toHaveLength(1);

  a.apps.splice(a.apps.indexOf(app!), 1);
  await a.bindings();
  await a.teardown();
  const [again, ...others] = [(await a.upgrade()).MCP_ACCESS_AUD, a.agents()].flat();
  expect(others).toMatchObject([{ aud: again }]);
  expect(again).not.toBe(app!.aud);

  // Every other application is a missing part of the installation.
  a.apps.splice(
    a.apps.findIndex(({ domain }) => domain!.endsWith("/signed/*")),
    1,
  );
  await expect(a.upgrade()).rejects.toThrow("Missing Access application");
});

test("an install keeps a hostname that needs a moment to start", async () => {
  let failures = 3;
  const slow = (_: string, usual: Response) =>
    failures-- > 0 ? new Response("error code: 1104", { status: 500 }) : usual;
  expect(await installation().expose(slow)).toEqual({ attached: true, error: "" });
});

test("an install detaches a hostname that Access does not protect", async () => {
  const open = (path: string, usual: Response) => (path === "/" ? new Response("console") : usual);
  const { attached, error } = await installation().expose(open);
  expect(attached).toBe(false);
  expect(error).toContain("Closed the new route");
});

test("the checks after a deployment notice that agents have no sign-in", async () => {
  const origin = "https://tf.example.org";
  const env = { APP_ORIGIN: origin, ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com" };
  const redirect = () => visit("/", env.ACCESS_TEAM_DOMAIN);
  const check = async (mcp: Response) => {
    vi.stubGlobal("fetch", async (url: string) => {
      const path = url.slice(origin.length);
      return path === "/mcp" ? mcp : visit(path, env.ACCESS_TEAM_DOMAIN);
    });
    const warnings: string[] = [];
    const reached = await probe({ ...env, MCP_ACCESS_AUD: "a" }, (m) => warnings.push(m)).then(
      () => false,
      () => true,
    );
    return { reached, warnings: warnings.length };
  };
  const headers = { "WWW-Authenticate": "Bearer" };
  const denied = Response.json({ error: "invalid_token" }, { status: 401, headers });
  expect(await check(denied)).toEqual({ reached: false, warnings: 0 });
  expect(await check(redirect())).toEqual({ reached: false, warnings: 1 });
  const direct = Response.json({ errors: [{ status: "401" }] }, { status: 401 });
  expect(await check(direct)).toMatchObject({ reached: true });
});

test("workers.dev uses account-only access, survives propagation and refuses a renamed subdomain", async () => {
  const a = installation(true);
  let pending = true;
  const result = await a.expose((path, response) => {
    if (pending && path === "/.well-known/terraform.json") {
      pending = false;
      return new Response(null, { status: 404 });
    }
    return response;
  });
  expect(result).toEqual({ attached: true, error: "" });
  expect((await a.bindings()).APP_ORIGIN).toBe("https://tf-control-plane.acme.workers.dev");
  expect((await a.inventory()).join(" ")).toContain("Disable tf-control-plane.acme.workers.dev");
  a.rename();
  await expect(a.upgrade()).rejects.toThrow("subdomain changed");
});

test("unprotected workers.dev closes even after a crash between routing and verification", async () => {
  const a = installation(true);
  const result = await a.expose(
    (path, response) => (path === "/" ? new Response("open") : response),
    true,
  );
  expect(result.attached).toBe(false);
  expect(result.error).toContain("Closed the new route");
  a.apps.splice(
    a.apps.findIndex((app) => app.name === "tf console"),
    1,
  );
  const interrupted = await a.expose((_, response) => response, true);
  expect(interrupted.error).toContain("Immediately check and disable");
});

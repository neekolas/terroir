import { agentLevels, agentPermissions, type Capability } from "@terroir-infra/rbac";
import * as fc from "fast-check";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, test, vi } from "vitest";
import { Hono } from "hono";
import { ApiError, type AppEnv, type Env, type Principal } from "../platform";
import { teamApi } from "../team-api.fixture";
import { registerAgents } from "./agents";
import { agentObstacle, canContinue, permissions, visibility } from "./authorization";
import { registerRuns } from "../runs";
import { agentPerson, authenticate, delegate, revalidate } from "./credentials";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
afterEach(() => vi.unstubAllGlobals());

// Alex is in a team with the given access. Agents are allowed.
function host(access: { project?: object; prod?: object; own?: object } = {}) {
  const { db, env } = teamApi(registerAgents, { deployers: access });
  db.exec(`INSERT INTO users(id,email,subject) VALUES('alex','alex@example.test','alex-sub')`);
  db.exec("INSERT INTO team_memberships VALUES('deployers','alex')");
  db.exec("UPDATE organization_settings SET agents_enabled=1");
  return { db, env };
}
const inAnHour = () => "access:" + (Math.floor(Date.now() / 1000) + 3600);
const alex = (kind: "agent" | "user", scope = inAnHour()): Principal => ({
  kind,
  id: "alex",
  name: "alex@example.test",
  owner: false,
  scope,
  ...(kind === "agent" && { agent: "Claude Code" }),
});

const access = fc.option(
  fc.constantFrom(
    { access: "read" },
    { access: "plan" },
    { access: "write" },
    { access: "admin" },
    { access: "custom", runs: "apply", variables: "none", "state-versions": "read" },
  ),
  { nil: undefined },
);
const level = fc.option(fc.constantFrom(...agentLevels), { nil: undefined });

test("an agent may do what its person may do and their policy allows, and nothing else", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({ project: access, prod: access, own: access }),
      fc.record({ "prj-p": level, "ws-prod": level, "ws-own": level }),
      fc.constantFrom("member", "admin"),
      fc.boolean(),
      async (grants, rules, role, bootstrap) => {
        const { db, env } = host(grants);
        using _ = db;
        db.prepare("UPDATE users SET org_role=? WHERE id='alex'").run(role);
        if (bootstrap) db.exec("UPDATE workspaces SET name='platform-bootstrap' WHERE id='ws-own'");
        for (const [target, chosen] of Object.entries(rules))
          if (chosen)
            db.prepare(
              `INSERT INTO agent_rules(user_id,${target === "prj-p" ? "project_id" : "workspace_id"},level) VALUES('alex',?,?)`,
            ).run(target, chosen);
        const visible = await visibility(env, alex("agent"));
        for (const id of ["ws-prod", "ws-own"] as const) {
          const person = await permissions(env, alex("user"), id);
          const agent = await permissions(env, alex("agent"), id);
          const policy = agentPermissions(rules[id] ?? rules["prj-p"] ?? "none");
          const expected = bootstrap && id === "ws-own" ? [] : policy.filter((a) => person.has(a));
          expect([...agent].toSorted()).toEqual(expected.toSorted());
          expect(visible.workspaceIds.has(id)).toBe(agent.has("read"));
          for (const action of ["state:read", "outputs", "variables", "admin"] as Capability[])
            expect(agent.has(action)).toBe(false);
          const reason = await agentObstacle(env, alex("agent"), "apply", id);
          expect(reason).toBe(
            agent.has("apply") ? null : person.has("apply") ? "policy" : "person",
          );
        }
        // Nothing but names comes from the organization or a whole project.
        for (const project of [undefined, "prj-p"]) {
          const rights = await permissions(env, alex("agent"), undefined, project);
          expect([...rights].filter((action) => action !== "read")).toEqual([]);
        }
      },
    ),
  );
});

test("every switch stops an agent, also before an apply that it approved has started", async () => {
  const { db, env } = host({ own: { access: "write" } });
  db.exec("INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-own','approve')");
  const ended = alex("agent", "access:1");
  const approved = () => canContinue(env, ended, "apply", "ws-own");
  // The approval outlives the sign-in, but a new request needs a current one.
  expect(await approved()).toBe(true);
  expect(await revalidate(env, ended)).toBeNull();
  expect(await revalidate(env, alex("agent"))).toMatchObject({
    kind: "agent",
    agent: "Claude Code",
  });
  for (const [stop, start] of [
    [
      "UPDATE organization_settings SET agents_enabled=0",
      "UPDATE organization_settings SET agents_enabled=1",
    ],
    ["INSERT INTO agent_access(user_id,off) VALUES('alex',1)", "DELETE FROM agent_access"],
    ["INSERT INTO agent_access(user_id,blocked) VALUES('alex',1)", "DELETE FROM agent_access"],
    ["UPDATE agent_rules SET level='start'", "UPDATE agent_rules SET level='approve'"],
    [
      'UPDATE team_grants SET attributes=\'{"access":"plan"}\'',
      'UPDATE team_grants SET attributes=\'{"access":"write"}\'',
    ],
    ["UPDATE users SET disabled=1", "UPDATE users SET disabled=0"],
  ] as const) {
    db.exec(stop);
    expect(await approved(), stop).toBe(false);
    db.exec(start);
    expect(await approved(), start).toBe(true);
  }
});

test("an agent that may only start runs never stops an apply, also one that starts meanwhile", async () => {
  const { db, env } = host({ own: { access: "write" } });
  const id = "run-" + "a".repeat(16);
  let seen = "plan";
  let now = "plan";
  const actor = {
    snapshot: () => ({ id, workspaceId: "ws-own", phase: seen, plan: {}, apply: {} }),
    cancel: (_kind: string, _by: object, _reason: string, only?: string) => (only ?? now) === now,
  };
  Object.assign(env, { RUNS: { getByName: () => actor } });
  const app = new Hono<AppEnv>();
  app.use("*", (c, next) => {
    c.set("principal", alex("agent"));
    return next();
  });
  app.onError((e) => new Response(null, { status: e instanceof ApiError ? e.status : 500 }));
  registerRuns(app);
  const cancel = async (level: string) => {
    db.exec("DELETE FROM agent_rules");
    db.exec(
      `INSERT INTO agent_rules(user_id,workspace_id,level) VALUES('alex','ws-own','${level}')`,
    );
    const path = `/api/v2/runs/${id}/actions/cancel`;
    return (await app.request(path, { method: "POST", body: "{}" }, env)).status;
  };
  expect(await cancel("view")).toBe(403);
  expect(await cancel("start")).toBe(202);
  now = "apply";
  expect(await cancel("start")).toBe(409);
  seen = "apply";
  expect(await cancel("start")).toBe(403);
  expect(await cancel("approve")).toBe(202);
});

test("a sign-in counts only at the address it was made for, and only for a known person", async () => {
  const { db, env } = host();
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  vi.stubGlobal("fetch", async () => Response.json({ keys: [key] }));
  Object.assign(env, {
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "console",
    MCP_ACCESS_AUD: "agents",
  });
  const jwt = (aud: string, email = "Alex@example.test", sub = "alex-sub") =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer("https://team.cloudflareaccess.com")
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const console = async (assertion: string) =>
    authenticate(
      new Request("https://terroir.test/api/internal/session", {
        headers: { "Cf-Access-Jwt-Assertion": assertion },
      }),
      env,
    );
  expect(await console(await jwt("console"))).toMatchObject({ kind: "user", id: "alex" });
  expect(await console(await jwt("agents"))).toBeNull();
  expect(await agentPerson(env, await jwt("agents"))).toMatchObject({ kind: "agent", id: "alex" });
  expect(await agentPerson(env, await jwt("console"))).toBeNull();

  // Whoever has not signed in with a browser gets no account through an agent.
  for (const [email, sub] of [
    ["new@example.test", "new-sub"],
    ["alex@example.test", "other-sub"],
    ["owner@example.test", "alex-sub"],
  ])
    await expect(agentPerson(env, await jwt("agents", email, sub))).rejects.toMatchObject({
      status: 403,
    });
  expect(db.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 2 });

  // One application for both would let an agent use the console.
  env.MCP_ACCESS_AUD = env.ACCESS_AUD;
  expect(await agentPerson(env, await jwt("console"))).toBeNull();
  env.MCP_ACCESS_AUD = undefined;
  expect(await agentPerson(env, await jwt("agents"))).toBeNull();
});

test("a tool reaches only the listed parts of the API", async () => {
  const { env } = host();
  const ask = (env: Env, method: string, path: string) => {
    const request = new Request("https://terroir.test" + path, { method });
    return authenticate(delegate(request, alex("agent")), env);
  };
  for (const [method, path] of [
    ["GET", "/api/v2/organizations/acme/workspaces"],
    ["GET", "/api/v2/workspaces/ws-own/all-vars"],
    ["GET", "/api/v2/runs/run-a"],
    ["POST", "/api/v2/runs"],
    ["POST", "/api/v2/runs/run-a/actions/apply"],
  ])
    expect(await ask(env, method, path), path).toMatchObject({ kind: "agent", id: "alex" });
  for (const [method, path] of [
    ["GET", "/api/v2/workspaces/ws-own/current-state-version"],
    ["GET", "/api/v2/state-versions/sv-1/outputs"],
    ["GET", "/api/v2/plans/plan-a/json-output"],
    ["GET", "/api/v2/plans/plan-a"],
    ["GET", "/api/v2/workspaces/ws-own/vars"],
    ["GET", "/api/v2/organizations/acme/teams"],
    ["GET", "/api/v2/account/details"],
    ["GET", "/api/internal/agents"],
    ["GET", "/api/v1/admin/audit"],
    ["POST", "/api/v2/runs/run-a/actions/force-cancel"],
    ["POST", "/api/v2/runs/run-a/actions/retry"],
    ["POST", "/api/v2/workspaces/ws-own/vars"],
    ["POST", "/api/v2/workspaces/ws-own/runs"],
    ["PATCH", "/api/v2/workspaces/ws-own"],
    ["DELETE", "/api/v2/runs/run-a"],
  ])
    await expect(ask(env, method, path), path).rejects.toMatchObject({ status: 403 });
});

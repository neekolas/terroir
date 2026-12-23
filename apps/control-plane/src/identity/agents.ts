import { agentLevels, agentLimit, type AgentLevel, type Capability } from "@terroir-infra/rbac";
import { agentActivity, agentsLastUsed, webhooks } from "../events";
import { fail, type App, type Ctx, type Env } from "../platform";
import { dashboard } from "../ownership";
import { payload } from "./common";
import { requirePermission, visibility } from "./authorization";
import { activeUserQuery } from "./lifecycle";
import { bootstrapName } from "../directory/input";
import { publicHost } from "../webhooks/address";

type Rule = { target: string; level: AgentLevel };

// Only the person decides what their agents may do, in their own browser session.
function person(c: Ctx) {
  if (!dashboard(c)) fail(403, "Manage agents from a browser session");
  return c.var.principal;
}
async function flag(c: Ctx) {
  const { enabled } = await payload(c);
  if (typeof enabled !== "boolean") fail(422, "Expected true or false");
  c.set("change", enabled ? "on" : "off");
  return enabled;
}

async function overview(c: Ctx) {
  const p = person(c);
  const { projectIds, workspacePermissions, workspaceProjects, permissionsWhenAdded } =
    await visibility(c.env, p);
  const [settings, access, rules, sources, own, hosts] = await c.var.db.batch<
    Record<string, unknown>
  >([
    c.var.db.prepare("SELECT agents_enabled FROM organization_settings"),
    c.var.db.prepare("SELECT off,blocked FROM agent_access WHERE user_id=?").bind(p.id),
    c.var.db
      .prepare(
        "SELECT coalesce(workspace_id,project_id) AS target,level FROM agent_rules WHERE user_id=?",
      )
      .bind(p.id),
    // An approved run in one of these starts a run elsewhere that applies by itself.
    c.var.db.prepare(`SELECT DISTINCT e.source FROM run_triggers e
      JOIN workspaces d ON d.id=e.destination
      WHERE json_extract(d.settings,'$.autoApplyRunTrigger')=1`),
    c.var.db.prepare("SELECT id FROM workspaces WHERE bootstrap=1"),
    c.var.db.prepare("SELECT host FROM agent_webhook_hosts"),
  ]);
  const listed = new Set(hosts.results.map((r) => r.host as string));
  for (const { id } of own.results) workspacePermissions.delete(id as string);
  const policy = rules.results as Rule[];
  const separate = new Set(policy.map((r) => r.target));
  const cascading = new Set(sources.results.map((r) => r.source as string));
  const reach = (target: string): [string, Set<Capability>][] =>
    [...workspacePermissions].filter(
      ([id]) => id === target || (workspaceProjects.get(id) === target && !separate.has(id)),
    );
  const receivers = await webhooksOf(c.env, p.id);
  return c.json({
    // Skips one that is about to end because its host is gone from the list.
    webhooks: receivers && receivers.filter(({ host }) => listed.has(host)),
    address: c.env.MCP_ACCESS_AUD ? c.env.APP_ORIGIN + "/mcp" : null,
    enabled: !!settings.results[0]?.agents_enabled,
    off: !!access.results[0]?.off,
    blocked: !!access.results[0]?.blocked,
    rules: policy.map(({ target, level }) => {
      const covered = reach(target);
      const held = covered.map(([, permitted]) => permitted);
      if (!held.length && projectIds.has(target)) held.push(permissionsWhenAdded(target));
      return {
        target,
        level,
        // What the person may do there. Their agents can never do more.
        limit: agentLimit(held),
        cascades:
          level === "approve" &&
          covered.some(([id, permitted]) => permitted.has("apply") && cascading.has(id)),
      };
    }),
  });
}

// The switches on the page have to work even if this does not.
async function webhooksOf(env: Env, id: string) {
  try {
    return await webhooks(env).list(id);
  } catch (e) {
    console.error("Webhooks unavailable", (e as Error).name);
    return null;
  }
}

async function setRule(c: Ctx) {
  const p = person(c);
  const target = c.req.param("target")!;
  const { level } = await payload(c);
  if (!agentLevels.includes(level as AgentLevel)) fail(422, "Unknown level");
  c.set("change", level as string);
  const { projectIds, workspaceIds } = await visibility(c.env, p);
  const column = projectIds.has(target) ? "project_id" : "workspace_id";
  if (column === "workspace_id" && !workspaceIds.has(target))
    fail(404, "Project or workspace not found");
  // Agents can never reach the workspace that manages Terroir itself. The
  // installer gives it a project of the same name.
  const saved = await c.var.db
    .prepare(`INSERT INTO agent_rules(user_id,${column},level)
      SELECT u.id,?,? FROM (${activeUserQuery}) u
      WHERE NOT EXISTS (SELECT 1 FROM ${column === "project_id" ? "projects" : "workspaces"}
        WHERE id=? AND name=?)
      ON CONFLICT(user_id,${column}) DO UPDATE SET level=excluded.level RETURNING level`)
    .bind(target, level as string, p.id, target, bootstrapName)
    .first();
  if (!saved) fail(422, "Agents cannot manage Terroir itself");
  return c.body(null, 204);
}

async function setSwitch(c: Ctx, userId: string, column: "off" | "blocked", enabled: boolean) {
  const saved = await c.var.db
    .prepare(`INSERT INTO agent_access(user_id,${column})
      SELECT u.id,? FROM (${activeUserQuery}) u WHERE true
      ON CONFLICT(user_id) DO UPDATE SET ${column}=excluded.${column} RETURNING user_id`)
    .bind(Number(!enabled), userId)
    .first();
  if (!saved) fail(404, "Active member not found");
  return c.body(null, 204);
}

// Only the person's own agents. The audit log covers everyone, for admins.
async function activity(c: Ctx) {
  const p = person(c);
  const before = c.req.query("before");
  if (before !== undefined && !/^[1-9]\d{0,14}$/.test(before)) fail(400, "Invalid cursor");
  const [{ calls, next }, { workspaceIds }] = await Promise.all([
    agentActivity(c.env, p.id, before ? Number(before) : undefined),
    visibility(c.env, p),
  ]);
  return c.json({
    calls: calls.map(({ target, workspaceId, ...call }) => ({
      ...call,
      runId: /^run-[A-Za-z0-9]{16,64}$/.test(target) ? target : undefined,
      workspaceId: workspaceId && workspaceIds.has(workspaceId) ? workspaceId : undefined,
      host: call.tool.startsWith("webhook_") ? target : undefined,
    })),
    next,
  });
}

export function registerAgents(app: App) {
  app.get("/api/internal/agents", overview);
  app.get("/api/internal/agents/activity", activity);
  app.put("/api/internal/agents", async (c) => {
    person(c);
    const enabled = await flag(c);
    await requirePermission(c, "admin");
    await c.var.db
      .prepare("UPDATE organization_settings SET agents_enabled=?")
      .bind(Number(enabled))
      .run();
    return c.body(null, 204);
  });
  app.put("/api/internal/agents/mine", async (c) =>
    setSwitch(c, person(c).id, "off", await flag(c)),
  );
  app.put("/api/internal/agents/rules/:target", setRule);
  app.delete("/api/internal/agents/rules/:target", async (c) => {
    const target = c.req.param("target");
    await c.var.db
      .prepare("DELETE FROM agent_rules WHERE user_id=? AND coalesce(workspace_id,project_id)=?")
      .bind(person(c).id, target)
      .run();
    return c.body(null, 204);
  });
  // The person's own webhooks. The agent that added one can add it again.
  app.delete("/api/internal/agents/webhooks/:id", async (c) => {
    if (!(await webhooks(c.env).remove(c.req.param("id"), person(c).id)))
      fail(404, "Webhook not found");
    return c.body(null, 204);
  });
  app.get("/api/internal/agents/webhook-hosts", async (c) => {
    person(c);
    await requirePermission(c, "admin");
    const { results } = await c.var.db
      .prepare("SELECT host FROM agent_webhook_hosts ORDER BY host")
      .all<{ host: string }>();
    return c.json({ hosts: results.map(({ host }) => host) });
  });
  app.put("/api/internal/agents/webhook-hosts/:host", async (c) => {
    person(c);
    await requirePermission(c, "admin");
    const host = publicHost(c.req.param("host"));
    if (!host) fail(422, "Enter a public host name, such as hooks.example.com");
    if (host === new URL(c.env.APP_ORIGIN).host) fail(422, "Terroir cannot call itself");
    await c.var.db
      .prepare("INSERT OR IGNORE INTO agent_webhook_hosts(host) VALUES(?)")
      .bind(host)
      .run();
    return c.body(null, 204);
  });
  app.delete("/api/internal/agents/webhook-hosts/:host", async (c) => {
    person(c);
    await requirePermission(c, "admin");
    const host = publicHost(c.req.param("host")) ?? "";
    await c.var.db.prepare("DELETE FROM agent_webhook_hosts WHERE host=?").bind(host).run();
    // Without this they end with their next check, unless the host is back by then.
    await webhooks(c.env)
      .endHost(host)
      .catch(() => console.warn("Webhooks of a removed host not ended yet"));
    return c.body(null, 204);
  });
  app.get("/api/internal/agents/people", async (c) => {
    person(c);
    await requirePermission(c, "admin");
    const lastUsed = new Map((await agentsLastUsed(c.env)).map((row) => [row.person, row.at]));
    const { results } = await c.var.db
      .prepare(`SELECT u.id,u.email,ifnull(a.off,0) AS off,ifnull(a.blocked,0) AS blocked,
        (SELECT json_group_array(json_object('target',coalesce(r.workspace_id,r.project_id),'level',r.level))
          FROM agent_rules r WHERE r.user_id=u.id) AS rules
        FROM users u LEFT JOIN agent_access a ON a.user_id=u.id
        WHERE u.disabled=0 AND (a.user_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM agent_rules r WHERE r.user_id=u.id)
          OR u.id IN (SELECT value FROM json_each(?)))
        ORDER BY u.email`)
      .bind(JSON.stringify([...lastUsed.keys()]))
      .all<{ id: string; email: string; off: number; blocked: number; rules: string }>();
    return c.json({
      people: results.map((r) => ({
        id: r.id,
        email: r.email,
        off: !!r.off,
        blocked: !!r.blocked,
        lastUsed: lastUsed.get(r.id),
        rules: JSON.parse(r.rules) as Rule[],
      })),
    });
  });
  // An admin can stop a person's agents, but never change what they may do.
  app.put("/api/internal/agents/people/:id", async (c) => {
    person(c);
    const enabled = await flag(c);
    await requirePermission(c, "admin");
    return setSwitch(c, c.req.param("id"), "blocked", enabled);
  });
}

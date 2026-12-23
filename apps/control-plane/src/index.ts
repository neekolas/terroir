import { credentialType } from "./ownership";
import { registerInstall } from "./install";
import { errorResponse } from "@terroir-infra/tfe-protocol";
import { Hono } from "hono";
import { routePath } from "hono/route";
import { ApiError, fail, requestLimit, type AppEnv, type Ctx, type Env } from "./platform";
import { registerIdentity, authenticate, bootstrapStatus } from "./identity";
import { registerDirectory } from "./directory";
import { registerState } from "./state";
import { registerVariables } from "./variables";
import { registerRuns } from "./runs";
import { registerLogSockets } from "./runs/log-socket";
import { registerRunner } from "./runner";
import { registerGateway } from "./gateway";
import { registerEvents, beginMutation, finishMutation, audit } from "./events";
import { maintenanceEnabled, registerMaintenance } from "./maintenance";
import { gate, activeUpgrade, type Upgrade } from "./state/gate";
import { registerAutomation, tick } from "./automation";
import { registerMcp } from "./mcp";

export { ProjectDO } from "./directory";
export { WorkspaceDO } from "./state";
export { RunDO, RunWorkflow } from "./runs";
export { VariableSetDO } from "./variables";
export { RunnerDO } from "./runner";
export { GatewayAuthority } from "./gateway";
export { AuditSinkDO, OrgHubDO } from "./events";
export { AgentWebhooksDO } from "./webhooks/actor";

// Browser and bearer clients share handlers, never authentication paths.
const app = new Hono<AppEnv>({
  getPath: (req) =>
    new URL(req.url).pathname
      .replace(/^\/api\/internal\/v2\//, "/api/v2/")
      .replace(/^\/api\/internal\/admin\//, "/api/v1/admin/"),
});
app.onError((e, c) => {
  if (e instanceof ApiError) {
    const response = errorResponse(e.status, e.message, e.title);
    if (e.status === 429) {
      response.headers.set("Retry-After", "30");
      // go-tfe reads only this header and tries up to 30 more times. It must
      // be a number of seconds. Without it all tries end within seconds.
      response.headers.set("X-RateLimit-Reset", "10");
    }
    return response;
  }
  if (e instanceof SyntaxError) return errorResponse(400, "Invalid request body");
  // Never log the request URL, credentials, SQL parameters or body.
  console.error("Unhandled request error", c.req.method, routePath(c), e.name);
  return errorResponse(500, "Internal server error");
});
app.notFound(async (c) => {
  if (
    !c.env.ASSETS ||
    !["GET", "HEAD"].includes(c.req.method) ||
    /^\/(api|internal|signed|oauth|ws|mcp|\.well-known)(\/|$)/.test(c.req.path)
  )
    return errorResponse(404, "Not found");
  if ((await gate(c.env)).active_upgrade)
    return c.html(
      "<!doctype html><title>Terroir maintenance</title><main><h1>Terroir is being upgraded</h1><p>Try again in a few minutes.</p></main>",
      503,
      { "Cache-Control": "no-store", "Retry-After": "30" },
    );
  return c.env.ASSETS.fetch(c.req.raw);
});

app.get("/.well-known/terraform.json", (c) =>
  c.json({
    "tfe.v2": "/api/v2/",
    "tfe.v2.1": "/api/v2/",
    "tfe.v2.2": "/api/v2/",
    "state.v2": "/api/v2/",
    "login.v1": {
      client: "terraform-cli",
      grant_types: ["authz_code"],
      authz: "/oauth/authorize",
      token: "/oauth/token",
      ports: [10000, 10010],
    },
  }),
);
app.get("/api/v2/ping", (c) =>
  c.body(null, 204, { "TFP-API-Version": "2.7", "TFP-AppName": "Terraform Enterprise" }),
);

// Existing runners authenticate separately and must be able to checkpoint,
// stop and release their state locks while the installation drains.
async function paused(c: Ctx) {
  const path = c.req.path;
  if (path.startsWith("/internal/") || path.startsWith("/oauth/")) return false;
  // An agent can still read. Its changes arrive here again as API requests.
  if (path === "/mcp") return false;
  const row = await gate(c.env);
  if (!row.enabled) return false;
  const upgrade = activeUpgrade(c.env, row);
  if (upgrade) return !upgradeWrite(c, upgrade);
  return (
    c.req.method === "POST" &&
    /^\/api\/(?:v2\/(?:runs|runs\/[^/]+\/actions\/(?:apply|retry)|workspaces\/[^/]+\/configuration-versions)|internal\/drift\/[^/]+\/check)$/.test(
      path,
    )
  );
}

function upgradeWrite(c: Ctx, u: Upgrade) {
  const { path, method } = c.req;
  if (method === "PUT" && path.startsWith("/signed/")) {
    if (path.endsWith("/configuration-versions/" + u.configurationId + "/upload"))
      return u.phase === "configuring" && u.configurationId !== null;
    return u.phase === "draining" && path.includes("/state-versions/");
  }
  const p = c.var.principal;
  if (p?.kind === "management")
    return (
      u.phase === "draining" ||
      (u.phase === "configuring" && p.id === u.runId && p.workspaceId === u.workspaceId)
    );
  if (!p || p.kind !== "user" || !p.owner || p.id !== u.ownerId) return false;
  if (path === "/api/v1/admin/upgrade") return true;
  if (
    method === "POST" &&
    (/^\/api\/v2\/runs\/[^/]+\/actions\/(cancel|force-cancel|discard)$/.test(path) ||
      /^\/api\/v2\/workspaces\/[^/]+\/actions\/(unlock|force-unlock|reconcile)$/.test(path))
  )
    return true;
  if (u.phase === "verifying") return path.startsWith("/api/v1/admin/gateway/");
  if (u.phase !== "configuring" || c.req.header("X-Terroir-Upgrade") !== u.id || method !== "POST")
    return false;
  return (
    path === "/api/v2/runs" ||
    path === "/api/v2/workspaces/" + u.workspaceId + "/configuration-versions" ||
    (u.runId !== null && path === "/api/v2/runs/" + u.runId + "/actions/apply")
  );
}

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (/%2f|%5c|%00|\/\//i.test(path)) fail(400, "Ambiguous path");
  const browser = /^\/(api\/internal|ws)(\/|$)/.test(path);
  const mutation = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
  const protectedRoute = browser || /^\/api\/(v2|v1\/admin)(\/|$)/.test(path);
  if (protectedRoute) {
    if (
      browser &&
      (mutation || path.startsWith("/ws/")) &&
      c.req.header("Origin") !== c.env.APP_ORIGIN
    )
      fail(403, "Invalid origin");
    const principal = await authenticate(c.req.raw, c.env);
    if (!principal) fail(401, "Authentication required");
    c.set("principal", principal);
  }
  c.set("db", c.env.DB.withSession("first-primary"));
  if (mutation && (await paused(c))) {
    // Only this pre-handler decision proves a write was never attempted.
    const response = errorResponse(503, "Deployment in progress. Retry after maintenance.");
    response.headers.set("X-Terroir-Admission", "paused");
    response.headers.set("Retry-After", "2");
    return response;
  }
  const route = routePath(c, -1);
  // Run decisions have their own transactional outbox in RunDO.
  const intent =
    mutation &&
    protectedRoute &&
    route.startsWith("/api/") &&
    route !== "/api/v2/runs/:id/actions/:action"
      ? await beginMutation(c, route)
      : null;
  await next();
  if (c.res.status === 101) return;
  if (intent) await finishMutation(c.env, intent, c.res.status, c.var);
  if (route === "/api/v2/runs/:id/actions/:action" && c.res.status === 403) {
    const [, runId, action] =
      /^\/api\/v2\/runs\/(run-[a-zA-Z0-9]+)\/actions\/([a-z-]+)$/.exec(c.req.path) ?? [];
    await audit(c.env, c.var.principal, "run.denied", runId ?? c.env.ORG_NAME, {
      status: 403,
      reason: action,
      permission: c.var.requiredPermission ?? action,
    });
  }
  c.header("Cache-Control", "no-store");
  if (!c.res.headers.has("Referrer-Policy")) c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  // A framed dashboard would send its own valid Origin with every click.
  c.header("X-Frame-Options", "DENY");
  if (!c.res.headers.has("Content-Security-Policy"))
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
});
app.get("/api/internal/session", async (c) => {
  const { name, id, kind, email, owner, orgRole } = c.var.principal;
  return c.json({
    principal: {
      id,
      name,
      email,
      owner,
      orgRole,
      kind,
      credentialType: credentialType(c.var.principal),
    },
    organization: c.env.ORG_NAME,
    bootstrap: await bootstrapStatus(c.env),
  });
});
registerIdentity(app);
registerDirectory(app);
registerInstall(app);
registerState(app);
registerRuns(app);
registerLogSockets(app);
registerRunner(app);
registerVariables(app);
registerGateway(app);
registerEvents(app);
registerAutomation(app);
registerMaintenance(app);
registerMcp(app);

function stateUpload(method: string, path: string) {
  // A workspace can itself be named "state-versions". Only the actual
  // upload endpoint may stream past the permission snapshot.
  return (
    method === "POST" && /^\/api\/(?:internal\/)?v2\/workspaces\/[^/]+\/state-versions$/.test(path)
  );
}
function limit(req: Request, env: Env) {
  const maximum = requestLimit(env);
  const path = new URL(req.url).pathname;
  if (/^\/(signed|internal)\//.test(path) || stateUpload(req.method, path)) return maximum;
  return Math.min(1024 * 1024, maximum);
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (
      url.origin !== env.APP_ORIGIN &&
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(env.APP_ORIGIN).hostname)
    )
      return errorResponse(404, "Not found");
    if (!request.body) return app.fetch(request, env, ctx);
    const max = limit(request, env);
    const length = request.headers.get("Content-Length");
    if (length && (!/^\d+$/.test(length) || Number(length) > max))
      return errorResponse(413, "Request too large");
    let bytes = 0;
    const body = request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > max) fail(413, "Request too large");
          controller.enqueue(chunk);
        },
      }),
    );
    // Never hold a directory or permission snapshot while a client is still
    // sending its mutation. Streaming transfers check authority at commit.
    if (
      url.pathname === "/mcp" ||
      (url.pathname.startsWith("/api/") && !stateUpload(request.method, url.pathname))
    ) {
      let buffered;
      try {
        buffered = await new Response(body).arrayBuffer();
      } catch {
        return bytes > max
          ? errorResponse(413, "Request too large")
          : errorResponse(400, "Incomplete request body");
      }
      return app.fetch(new Request(request, { method: request.method, body: buffered }), env, ctx);
    }
    const res = await app.fetch(new Request(request, { method: request.method, body }), env, ctx);
    return bytes > max ? errorResponse(413, "Request too large") : res;
  },
  async scheduled(controller, env) {
    if (!(await maintenanceEnabled(env))) await tick(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

import { Hono } from "hono";
import { routePath } from "hono/route";
import { ApiError, fail, type AppEnv, type Env } from "./platform";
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
import { registerAutomation, tick } from "./automation";

export { ProjectDO } from "./directory";
export { WorkspaceDO } from "./state";
export { RunDO, RunWorkflow } from "./runs";
export { VariableSetDO } from "./variables";
export { RunnerDO } from "./runner";
export { GatewayAuthority } from "./gateway";
export { AuditSinkDO, OrgHubDO } from "./events";

// Browser and bearer clients share handlers, never authentication paths.
const app = new Hono<AppEnv>({
  getPath: (req) =>
    new URL(req.url).pathname
      .replace(/^\/api\/internal\/v2\//, "/api/v2/")
      .replace(/^\/api\/internal\/admin\//, "/api/v1/admin/"),
});
function errorResponse(status: number, detail: string) {
  return Response.json(
    { errors: [{ status: String(status), detail, title: detail }] },
    {
      status,
      headers: { "Content-Type": "application/vnd.api+json", "Cache-Control": "no-store" },
    },
  );
}
app.onError((e, c) => {
  if (e instanceof ApiError) return errorResponse(e.status, e.message);
  if (e instanceof SyntaxError) return errorResponse(400, "Invalid request body");
  // Never log the request URL, credentials, SQL parameters or body.
  console.error("Unhandled request error", c.req.method, routePath(c), e.name);
  return errorResponse(500, "Internal server error");
});
app.notFound(() => errorResponse(404, "Not found"));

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
  // Stop admitting new work while the workspace barriers drain existing
  // writers. Keep checkpoint, cancel, reconciliation and unlock paths open.
  if (
    c.req.method === "POST" &&
    /^\/api\/(?:v2\/(?:runs|runs\/[^/]+\/actions\/(?:apply|retry)|workspaces\/[^/]+\/configuration-versions)|internal\/drift\/[^/]+\/check)$/.test(
      c.req.path,
    ) &&
    (await maintenanceEnabled(c.env))
  )
    fail(503, "Deployment in progress. Retry after maintenance.");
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
  if (intent) await finishMutation(c.env, intent, c.res.status, c.var.requiredPermission);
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
});
app.get("/api/internal/session", async (c) => {
  const { name, id, kind, email, owner, orgRole } = c.var.principal;
  return c.json({
    principal: { id, name, email, owner, orgRole, kind },
    organization: c.env.ORG_NAME,
    bootstrap: await bootstrapStatus(c.env),
  });
});
registerIdentity(app);
registerDirectory(app);
registerState(app);
registerRuns(app);
registerLogSockets(app);
registerRunner(app);
registerVariables(app);
registerGateway(app);
registerEvents(app);
registerAutomation(app);
registerMaintenance(app);

function stateUpload(method: string, path: string) {
  // A workspace can itself be named "state-versions". Only the actual
  // upload endpoint may stream past the permission snapshot.
  return (
    method === "POST" && /^\/api\/(?:internal\/)?v2\/workspaces\/[^/]+\/state-versions$/.test(path)
  );
}
function limit(req: Request, env: Env) {
  const maximum = Number(env.MAX_BODY_BYTES ?? 95 * 1024 * 1024);
  if (!Number.isSafeInteger(maximum) || maximum <= 0) throw Error("Invalid request limit");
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
    if (url.pathname.startsWith("/api/") && !stateUpload(request.method, url.pathname)) {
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

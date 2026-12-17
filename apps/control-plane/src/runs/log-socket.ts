import type { Phase } from "@terroir-infra/runner-port";
import { can } from "../identity";
import { fail, run, type App, type Env, type Principal } from "../platform";
import type { LogStore } from "./log";
import type { RunRecord } from "./model";

interface Subscription {
  principal: Principal;
  phase: Phase;
  offset: number;
  state: "ready" | "awaiting-ack" | "complete";
}

export function registerLogSockets(app: App) {
  app.get("/ws/runs/:id/:phase", (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") fail(426, "WebSocket required");
    const { id, phase } = c.req.param();
    const offsets = c.req.queries("offset") ?? ["0"];
    if (!/^run-[a-zA-Z0-9]{16,64}$/.test(id) || (phase !== "plan" && phase !== "apply"))
      fail(404, "Unknown run or phase");
    if (offsets.length !== 1 || !/^\d{1,15}$/.test(offsets[0])) fail(400, "Invalid log cursor");
    const p = c.var.principal;
    if (p.kind !== "user" || !p.scope?.startsWith("access:") || p.tokenId)
      fail(403, "Browser session required");
    // Forward only the verified identity and expiry. The actor looks up the
    // current workspace and permissions. Never forward a client principal header.
    return run(c.env, id).fetch("https://run/" + phase + "?offset=" + offsets[0], {
      headers: { Upgrade: "websocket", "X-User": p.id, "X-Scope": p.scope },
    });
  });
}

// Binary frames have the same STX/data/ETX byte positions as signed HTTP.
// A cumulative decimal acknowledgement admits one more frame. A slow tab
// holds at most one outstanding 64 KiB frame, regardless of producer rate.
export class LogSockets {
  private readonly reading = new WeakSet<WebSocket>();
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
    private snapshot: () => RunRecord | null,
    private logs: LogStore,
  ) {}

  async accept(req: Request) {
    const r = this.snapshot();
    const url = new URL(req.url);
    const phase = url.pathname.slice(1);
    const principal: Principal = {
      kind: "user",
      id: req.headers.get("X-User")!,
      scope: req.headers.get("X-Scope")!,
      name: "",
      owner: false,
    };
    if (
      !r ||
      (phase !== "plan" && phase !== "apply") ||
      (phase === "apply" && r.planOnly) ||
      !(await can(this.env, principal, "runs:read", r.workspaceId))
    )
      return new Response(null, { status: 403 });
    if (this.snapshot()?.expired) return new Response(null, { status: 410 });
    if (this.ctx.getWebSockets().length >= 32) return new Response(null, { status: 429 });
    const offset = Number(url.searchParams.get("offset"));
    const last = this.ctx.storage.sql
      .exec<{ end: number }>(
        "SELECT start+size AS end FROM log WHERE phase=? ORDER BY seq DESC LIMIT 1",
        phase,
      )
      .toArray()[0];
    if (offset > (last?.end ?? 1)) return new Response(null, { status: 416 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [phase]);
    server.serializeAttachment({ principal, phase, offset, state: "ready" } satisfies Subscription);
    this.ctx.waitUntil(this.deliver(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  notify(phase?: Phase) {
    for (const ws of this.ctx.getWebSockets(phase)) {
      if (ws.readyState === WebSocket.OPEN && !this.reading.has(ws))
        this.ctx.waitUntil(this.deliver(ws));
    }
  }

  async message(ws: WebSocket, message: string | ArrayBuffer) {
    const sub: Subscription = ws.deserializeAttachment();
    if (message === "ping") {
      // Independent of the org socket. A heartbeat also repairs a missed
      // notification if the object was evicted between append and delivery.
      try {
        if (!(await this.allowed(sub))) return ws.close(4003, "Access changed");
        ws.send("pong");
        await this.deliver(ws);
      } catch {
        ws.close(1011, "Reconnect");
      }
      return;
    }
    if (sub.state !== "awaiting-ack" || message !== String(sub.offset))
      return ws.close(1008, "Invalid acknowledgement");
    sub.state = "ready";
    ws.serializeAttachment(sub);
    await this.deliver(ws);
  }

  private async allowed(sub: Subscription) {
    const r = this.snapshot();
    return (
      !!r &&
      !r.expired &&
      (await can(this.env, sub.principal, "runs:read", r.workspaceId)) &&
      !this.snapshot()?.expired &&
      Number(sub.principal.scope?.slice(7)) > Date.now() / 1000
    );
  }

  private async deliver(ws: WebSocket) {
    if (this.reading.has(ws)) return;
    this.reading.add(ws);
    try {
      const sub: Subscription = ws.deserializeAttachment();
      if (sub.state !== "ready") return;
      const r = this.snapshot();
      if (!r || r.expired) return ws.close(4003, "Log expired");
      const bytes = await this.logs.read(r, sub.phase, sub.offset, 65536);
      if (!bytes.length) return;
      // Reauthorize after storage I/O, including on replay after hibernation.
      if (!(await this.allowed(sub))) return ws.close(4003, "Access changed");
      if (ws.readyState !== WebSocket.OPEN) return;
      sub.state = bytes.at(-1) === 3 ? "complete" : "awaiting-ack";
      sub.offset += bytes.length;
      ws.serializeAttachment(sub);
      ws.send(bytes);
      if (sub.state === "complete") ws.close(1000, "Complete");
    } catch {
      ws.close(1011, "Reconnect");
    } finally {
      this.reading.delete(ws);
    }
  }
}

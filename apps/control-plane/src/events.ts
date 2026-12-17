import { DurableObject } from "cloudflare:workers";
import { getObject, putObject } from "./artifacts";
import { revalidate, requirePermission } from "./identity";
import { fail, id, type Env, type App, type Principal, type Row } from "./platform";

type Event = {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  details: Row;
};
function sink(env: Env) {
  return env.AUDIT.getByName("audit-sink:shard-0");
}
function hub(env: Env) {
  return env.ORG_HUB.getByName("org-hub:primary");
}

export async function audit(
  env: Env,
  actor: Principal,
  action: string,
  target: string,
  details: Row = {},
) {
  const safe: Row = {};
  for (const key of [
    "workspaceId",
    "runId",
    "receiptId",
    "serial",
    "sha256",
    "previousId",
    "failure",
    "uncertain",
    "phase",
    "provider",
    "expiresAt",
    "reason",
    "headId",
    "status",
    "method",
    "route",
    "repository",
    "ref",
    "rule",
    "permission",
    "workflow_ref",
    "actor",
    "sha",
    "run_id",
    "run_attempt",
    "event_name",
  ]) {
    const value = details[key];
    if (typeof value === "boolean" || typeof value === "number" || value === null)
      safe[key] = value;
    else if (typeof value === "string") safe[key] = value.slice(0, 512);
  }
  const eventId = typeof details.eventId === "string" ? action + "." + details.eventId : id("evt");
  await sink(env).record({
    id: eventId,
    at: new Date().toISOString(),
    actor: actor.id,
    action,
    target: target.slice(0, 256),
    details: safe,
  });
  // Sensitive reads should not force an endless cycle of refetches.
  if (!action.endsWith("read"))
    await hub(env)
      .notify()
      .catch(() => console.warn("Live update unavailable"));
}

// A socket advertises only that a fresh, permission-filtered snapshot is
// available. No entity names, membership data or payloads cross this channel.
export class OrgHubDO extends DurableObject<Env> {
  // A WebSocket upgrade must cross the actor boundary using fetch. RPC
  // results are structured clones and cannot carry the 101 response.
  override async fetch(request: Request) {
    const principal = JSON.parse(
      decodeURIComponent(request.headers.get("X-Principal")!),
    ) as Principal;
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(principal);
    pair[1].send(
      JSON.stringify({ type: "resync", seq: this.ctx.storage.kv.get<number>("seq") ?? 0 }),
    );
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async notify() {
    const seq = (this.ctx.storage.kv.get<number>("seq") ?? 0) + 1;
    this.ctx.storage.kv.put("seq", seq);
    const payload = JSON.stringify({
      type: "change",
      seq,
      action: "refresh",
      target: "organization",
    });
    const checks = new Map<string, Promise<Principal | null>>();
    await Promise.all(
      this.ctx.getWebSockets().map(async (socket) => {
        try {
          const p = socket.deserializeAttachment() as Principal;
          const key = JSON.stringify([p.id, p.scope]);
          if (!checks.has(key)) checks.set(key, revalidate(this.env, p));
          if (!(await checks.get(key))) return socket.close(4003, "Session expired");
          socket.send(payload);
        } catch {
          socket.close(1011, "Reconnect");
        }
      }),
    );
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (message !== "ping") return socket.close(1008, "Unsupported message");
    if (!(await revalidate(this.env, socket.deserializeAttachment())))
      return socket.close(4003, "Session expired");
    socket.send("pong");
  }
  webSocketClose(ws: WebSocket, code: number) {
    ws.close(code);
  }
}

function objectKey(segment: number) {
  return "audit/v1/" + String(segment).padStart(16, "0") + ".json";
}

// Seal a batch before leaving SQLite. The same exact bytes are written on
// every alarm retry, even if more events arrived while R2 was unavailable.
export class AuditSinkDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE, body TEXT NOT NULL)",
    );
  }
  async record(event: Event) {
    const { sql, kv } = this.ctx.storage;
    if (!kv.get("seen:" + event.id)) {
      this.ctx.storage.transactionSync(() => {
        const seq = (kv.get<number>("last") ?? 0) + 1;
        sql.exec("INSERT INTO pending VALUES(?,?,?)", seq, event.id, JSON.stringify(event));
        kv.put("last", seq);
        kv.put("seen:" + event.id, true);
        kv.put("event:" + seq, event.id);
        const old = kv.get<string>("event:" + (seq - 10000));
        if (old) {
          kv.delete("seen:" + old);
          kv.delete("event:" + (seq - 10000));
        }
      });
    }
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 5000);
  }
  async alarm() {
    const { sql, kv } = this.ctx.storage;
    const next = (kv.get<number>("archived") ?? 0) + 1;
    const high =
      kv.get<number>("sealed") ??
      Math.min((kv.get<number>("start") ?? 0) + 100, kv.get<number>("last") ?? 0);
    if (!high) return;
    const rows = sql
      .exec<{ body: string }>("SELECT body FROM pending WHERE seq<=? ORDER BY seq DESC", high)
      .toArray();
    if (!rows.length) return;
    kv.put("sealed", high);
    // Schedule before I/O so an extended outage survives alarm retry exhaustion.
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    const bytes = new TextEncoder().encode("[" + rows.map((r) => r.body).join(",") + "]");
    await putObject(this.env, this.env.AUDIT_BUCKET, objectKey(next), bytes);
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM pending WHERE seq<=?", high);
      kv.put("archived", next);
      kv.put("start", high);
      kv.delete("sealed");
    });
    if ((kv.get<number>("last") ?? 0) > high) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else await this.ctx.storage.deleteAlarm();
  }
  async page(before?: string) {
    const { sql, kv } = this.ctx.storage;
    const events: Event[] = [];
    let [segment, offset] = before?.split(".").map(Number) ?? [0, 0];

    const archived = kv.get<number>("archived") ?? 0;
    if (!segment) {
      // A cursor into the pending batch uses the absolute event sequence.
      const last = offset || kv.get<number>("last") || 0;
      const rows = sql
        .exec<{ seq: number; body: string }>(
          "SELECT seq,body FROM pending WHERE seq<=? ORDER BY seq DESC LIMIT 51",
          last,
        )
        .toArray();
      for (const row of rows.slice(0, 50)) events.push(JSON.parse(row.body));
      if (rows.length > 50) return { events, next: "0." + rows[50].seq };
      segment = archived;
      offset = offset && !rows.length ? Math.max(0, (kv.get<number>("start") ?? 0) - offset) : 0;
    }
    // Keep the number of R2 reads bounded even for low-traffic installations.
    for (let i = 0; segment > 0 && segment <= archived && i < 5 && events.length < 50; i++) {
      const bytes = await getObject(this.env, this.env.AUDIT_BUCKET, objectKey(segment));
      if (!bytes) throw Error("Missing audit segment");
      const batch = JSON.parse(new TextDecoder().decode(bytes)) as Event[];
      const start = offset;
      if (start >= batch.length) {
        offset = start - batch.length;
        segment--;
        continue;
      }
      const selected = batch.slice(start, start + 50 - events.length);
      events.push(...selected);
      if (selected.length + start < batch.length)
        return { events, next: segment + "." + (start + selected.length) };
      segment--;
      offset = 0;
    }
    return { events, next: segment ? segment + "." + offset : null };
  }
}

export function registerEvents(app: App) {
  app.get("/api/internal/audit", async (c) => {
    await requirePermission(c, "owner");
    const before = c.req.query("before");
    if (before !== undefined && !/^\d{1,15}\.\d{1,15}$/.test(before))
      fail(400, "Invalid audit cursor");
    return c.json(await sink(c.env).page(before));
  });
  app.get("/ws/org", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") fail(426, "WebSocket required");
    return hub(c.env).fetch("https://hub/org", {
      headers: {
        Upgrade: "websocket",
        "X-Principal": encodeURIComponent(JSON.stringify(c.var.principal)),
      },
    });
  });
}

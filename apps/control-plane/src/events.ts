import { sha256Hex } from "@terroir-infra/crypto";
import { DurableObject } from "cloudflare:workers";
import { getObject, putObject } from "./artifacts";
import { revalidate, requirePermission } from "./identity";
import { fail, id, type Env, type Ctx, type App, type Principal, type Row } from "./platform";

type Event = {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  details: Row;
};

// What agents can follow. A run causes each of them at most once.
export type RunEventType =
  | "run.created"
  | "run.needs_approval"
  | "run.failed"
  | "run.completed"
  | "workspace.drift_detected";
const runEventTypes: Record<string, RunEventType> = {
  "run.created": "run.created",
  "run.planned": "run.needs_approval",
  "run.errored": "run.failed",
  "run.applied": "run.completed",
  "run.planned_and_finished": "run.completed",
  "run.canceled": "run.completed",
  "run.force_canceled": "run.completed",
  "run.discarded": "run.completed",
};
export type RunEvent = {
  seq: number;
  type: RunEventType;
  at: string;
  run: string;
  workspace: string;
};

function sink(env: Env) {
  return env.AUDIT.getByName("audit-sink:shard-0");
}
function hub(env: Env) {
  return env.ORG_HUB.getByName("org-hub:primary");
}
export function webhooks(env: Env) {
  return env.AGENT_WEBHOOKS.getByName("agent-webhooks:primary");
}

// Tells an agent's action from one of its person. The name is the agent's own claim.
const through = ({ kind, agent }: Principal): Row => (kind === "agent" ? { agent } : {});

function auditEvent(actor: Principal, action: string, target: string, details: Row): Event {
  const safe = through(actor);
  for (const key of [
    "workspaceId",
    "retryId",
    "staged",
    "aux",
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
    "manageTokens",
    "headId",
    "status",
    "method",
    "route",
    "repository",
    "ref",
    "rule",
    "ruleRevision",
    "latencyMs",
    "permission",
    "workflow_ref",
    "actor",
    "sha",
    "run_id",
    "run_attempt",
    "event_name",
    "repeats",
    "planOnly",
    "drift",
  ]) {
    const value = details[key];
    if (typeof value === "boolean" || typeof value === "number" || value === null)
      safe[key] = value;
    else if (typeof value === "string") safe[key] = value.slice(0, key === "reason" ? 2048 : 512);
  }
  const eventId = typeof details.eventId === "string" ? action + "." + details.eventId : id("evt");
  return {
    id: eventId,
    at: new Date().toISOString(),
    actor: actor.id,
    action,
    target: target.slice(0, 256),
    details: safe,
  };
}

export async function audit(
  env: Env,
  actor: Principal,
  action: string,
  target: string,
  details: Row = {},
) {
  await sink(env).record(auditEvent(actor, action, target, details));
  // Sensitive reads should not force an endless cycle of refetches.
  if (!/(read|download|denied)$/.test(action))
    await hub(env)
      .notify(action in runEventTypes)
      .catch(() => console.warn("Live update unavailable"));
}

// Anyone can cause these. Store the first one at once and count repeats, so
// that a flood adds a bounded number of events to the history.
export async function recordDenial(
  env: Env,
  actor: Principal,
  action: "auth.cli_login_failed" | "ci.oidc_exchange_denied",
  target: string,
  details: Row,
) {
  await sink(env).recordRepeated(auditEvent(actor, action, target, details));
}

// One tool call, or one event. An agent may ask for the same run every few seconds.
export async function recordAgentCall(
  env: Env,
  actor: Principal,
  tool: string,
  target: string,
  details: { status: number; workspaceId?: string; reason?: string },
) {
  await sink(env).recordRepeated(auditEvent(actor, "agent." + tool, target, details));
}

export const agentActivity = (env: Env, person: string, before?: number) =>
  sink(env).agentActivity(person, before);
export const agentsLastUsed = (env: Env) => sink(env).agentsLastUsed();

type RunEventQuery = {
  type: RunEventType;
  // Null starts from now. Otherwise the cursor of the answer before.
  after: string | null;
  workspaceId?: string;
  skipPlanOnly?: boolean;
  since?: string;
  limit: number;
};
// Does not know who asks. The caller leaves out what they may not see.
export const readRunEvents = (env: Env, query: RunEventQuery) => sink(env).runEvents(query);

// Signals that new run events may exist, and closes with 4003 once the agents
// of this person are turned off. Returns nothing if they have too many open.
export async function followRunEvents(env: Env, agent: Principal) {
  const { webSocket } = await hub(env).fetch("https://hub/agent", {
    headers: {
      Upgrade: "websocket",
      "X-Principal": encodeURIComponent(JSON.stringify(agent)),
    },
  });
  webSocket?.accept();
  return webSocket;
}

// These public endpoints have no authenticated middleware intent. Reserve
// a neutral event before consuming a one-time proof. Only a committed mint
// may supply the success action. A lost reply leaves the outcome unknown.
export async function beginCredential(
  env: Env,
  actor: Principal,
  action: "auth.cli_login_requested" | "ci.oidc_exchange_requested",
  target: string,
  details: Row = {},
) {
  const event = auditEvent(actor, action, target, details);
  try {
    await sink(env).begin(event);
  } catch {
    fail(503, "Credential audit temporarily unavailable");
  }
  return event.id;
}

type CredentialOutcome =
  | { action: "auth.cli_login"; status: 200 }
  | { action: "auth.cli_login_failed"; status: 400; reason: "invalid_grant" }
  | { action: "ci.oidc_exchange_succeeded"; status: 200; latencyMs: number }
  | { action: "ci.oidc_exchange_denied"; status: 409; reason: "jti_replayed"; latencyMs: number };

// Hono restores the middleware route index on return. Resolve the matched
// template against the canonical path now, without capturing query or body.
export async function beginMutation(c: Ctx, route: string) {
  const parts = c.req.path.split("/");
  let target = c.env.ORG_NAME;
  for (const [i, name] of route.split("/").entries()) {
    if (!name.startsWith(":") || /^:(action|kind|phase|provider)\b/.test(name)) continue;
    let value;
    try {
      value = decodeURIComponent(parts[i] ?? "");
    } catch {
      fail(400, "Invalid route encoding");
    }
    if (/^[\w.~-]{1,256}$/.test(value)) target = value;
  }
  const event = {
    id: id("evt"),
    at: new Date().toISOString(),
    actor: c.var.principal.id,
    action: c.req.method + " " + route,
    target,
    details: through(c.var.principal),
  };
  await sink(c.env).begin(event);
  return event.id;
}

export async function finishMutation(
  env: Env,
  eventId: string,
  result: number | CredentialOutcome,
  { requiredPermission, change }: { requiredPermission?: string; change?: string } = {},
) {
  // The intent is durable even if acknowledgement is lost. Never replace a
  // successful, one-time credential response with a retryable audit error.
  try {
    await sink(env).finish(eventId, result, requiredPermission, change);
    const status = typeof result === "number" ? result : result.status;
    if (status >= 200 && status < 300) await hub(env).notify();
  } catch {
    console.warn("Mutation acknowledgement unavailable", eventId);
  }
}

const agentConnections = 50;

// A socket advertises only that a fresh, permission-filtered snapshot is
// available. No entity names, membership data or payloads cross this channel.
export class OrgHubDO extends DurableObject<Env> {
  private tail = Promise.resolve();
  private queued?: Promise<void>;
  private runs = false;

  // A WebSocket upgrade must cross the actor boundary using fetch. RPC
  // results are structured clones and cannot carry the 101 response.
  override async fetch(request: Request) {
    const principal = JSON.parse(
      decodeURIComponent(request.headers.get("X-Principal")!),
    ) as Principal;
    const agent = principal.kind === "agent" && "agent:" + principal.id;
    if (agent && this.ctx.getWebSockets(agent).length >= agentConnections)
      return new Response(null, { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], agent ? [agent] : []);
    pair[1].serializeAttachment(principal);
    if (agent) return new Response(null, { status: 101, webSocket: pair[0] });
    pair[1].send(
      JSON.stringify({ type: "resync", seq: this.ctx.storage.kv.get<number>("seq") ?? 0 }),
    );
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  notify(run = false) {
    this.runs ||= run;
    // Revalidation yields to other RPCs. Let each broadcast finish before
    // assigning the next sequence. Changes arriving mid-flight can share
    // one subsequent refresh because sockets receive no entity data.
    if (!this.queued) {
      this.queued = this.tail.then(() => {
        this.queued = undefined;
        return this.broadcast();
      });
      this.tail = this.queued.catch(() => {});
    }
    return this.queued;
  }
  private async broadcast() {
    const { runs } = this;
    this.runs = false;
    const seq = (this.ctx.storage.kv.get<number>("seq") ?? 0) + 1;
    this.ctx.storage.kv.put("seq", seq);
    const payload = JSON.stringify({
      type: "change",
      seq,
      action: "refresh",
      target: "organization",
    });
    const checks = new Map<string, Promise<Principal | null>>();
    // Webhooks check their rights again after every change, like the sockets.
    const wake = webhooks(this.env)
      .wake()
      .catch(() => console.warn("Webhook signal unavailable"));
    await Promise.all([
      wake,
      ...this.ctx.getWebSockets().map(async (socket) => {
        try {
          const p = socket.deserializeAttachment() as Principal;
          const key = JSON.stringify([p.kind, p.id, p.scope]);
          if (!checks.has(key)) checks.set(key, revalidate(this.env, p));
          if (!(await checks.get(key))) return socket.close(4003, "Session expired");
          if (p.kind !== "agent") socket.send(payload);
          else if (runs) socket.send("runs");
        } catch {
          socket.close(1011, "Reconnect");
        }
      }),
    ]);
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (message !== "ping") return socket.close(1008, "Unsupported message");
    if (!(await revalidate(this.env, socket.deserializeAttachment())))
      return socket.close(4003, "Session expired");
    socket.send("pong");
  }
  webSocketClose(ws: WebSocket, code: number) {
    if (code !== 1006) ws.close();
  }
}

// What a person sees of their own agents. The audit log keeps all of it.
const activity = { rowsPerPerson: 2000, page: 25 };
export type AgentCall = {
  agent: string;
  tool: string;
  target: string;
  workspaceId: string | null;
  outcome: "ok" | "refused" | "failed";
  at: string;
  calls: number;
};
// Agents can also catch up on the run events of this time.
const weekAgo = () => new Date(Date.now() - 7 * 86400000).toISOString();

function objectKey(segment: number) {
  return "audit/v1/" + String(segment).padStart(16, "0") + ".json";
}

const encoder = new TextEncoder();
function receiptKey(eventId: string) {
  return "audit/receipts/v1/" + sha256Hex(encoder.encode(eventId));
}

// Seal a batch before leaving SQLite. The same exact bytes are written on
// every alarm retry, even if more events arrived while R2 was unavailable.
export class AuditSinkDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE, body TEXT NOT NULL)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS intents(event_id TEXT PRIMARY KEY, started INTEGER NOT NULL, body TEXT NOT NULL)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS denials(key TEXT PRIMARY KEY, started INTEGER NOT NULL, repeats INTEGER NOT NULL, body TEXT NOT NULL)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS agent_calls(person TEXT NOT NULL, seq INTEGER NOT NULL, agent TEXT NOT NULL, tool TEXT NOT NULL, target TEXT NOT NULL, workspaceId TEXT, outcome TEXT NOT NULL, started TEXT NOT NULL, at TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(person, seq))",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS agent_calls_started ON agent_calls(person, started)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS run_events(seq INTEGER NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, run TEXT NOT NULL, workspace TEXT NOT NULL, plan_only INTEGER NOT NULL, PRIMARY KEY(seq, type)) WITHOUT ROWID",
    );
    // The last event of each kind that was removed because of its age.
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS run_events_gone(type TEXT NOT NULL, workspace TEXT NOT NULL, plan_only INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(type, workspace, plan_only)) WITHOUT ROWID",
    );
  }
  private async arm() {
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 5000);
  }
  private append(event: Event) {
    const { sql, kv } = this.ctx.storage;
    const seq = (kv.get<number>("last") ?? 0) + 1;
    sql.exec("INSERT INTO pending VALUES(?,?,?)", seq, event.id, JSON.stringify(event));
    kv.put("last", seq);
    const type = runEventTypes[event.action];
    if (!type) return;
    const { workspaceId, planOnly, drift } = event.details as {
      workspaceId: string;
      planOnly?: boolean;
      drift?: boolean;
    };
    const insert = (type: RunEventType, skippable?: boolean) =>
      sql.exec(
        "INSERT INTO run_events VALUES(?,?,?,?,?,?)",
        seq,
        type,
        event.at,
        event.target,
        workspaceId,
        Number(!!skippable),
      );
    insert(type, planOnly);
    if (drift) insert("workspace.drift_detected");
  }
  // The events share the numbers of the audit log, which only grow. So a cursor
  // stays valid when the oldest events are gone, and `gone` tells which
  // workspaces lost some since then.
  runEvents({ type, after, workspaceId, skipPlanOnly, since = "", limit }: RunEventQuery) {
    const { sql, kv } = this.ctx.storage;
    const last = kv.get<number>("last") ?? 0;
    const start = after === null || !/^\d{1,15}$/.test(after) ? NaN : Number(after);
    if (!(start <= last)) {
      const unknown = after !== null;
      return { events: [], gone: [], unknown, start: last, cursor: String(last), hasMore: false };
    }
    const which = [start, type, workspaceId ?? null, Number(!skipPlanOnly)];
    const events = sql
      .exec<RunEvent>(
        `SELECT seq,type,at,run,workspace FROM run_events
          WHERE seq>? AND type=? AND workspace=coalesce(?,workspace) AND plan_only<=? AND at>=?
          ORDER BY seq LIMIT ?`,
        ...which,
        since,
        limit,
      )
      .toArray();
    const gone = sql
      .exec<{ workspace: string; seq: number }>(
        `SELECT workspace,max(seq) AS seq FROM run_events_gone
          WHERE seq>? AND type=? AND workspace=coalesce(?,workspace) AND plan_only<=?
          GROUP BY workspace`,
        ...which,
      )
      .toArray();
    const hasMore = events.length === limit;
    const cursor = String(hasMore ? events.at(-1)!.seq : last);
    return { events, gone, unknown: false, start, cursor, hasMore };
  }
  private pruneRunEvents() {
    const { sql } = this.ctx.storage;
    const old = `FROM run_events WHERE at<?
      AND seq IN (SELECT seq FROM run_events ORDER BY seq LIMIT 500)`;
    const before = weekAgo();
    sql.exec(
      `INSERT INTO run_events_gone SELECT type,workspace,plan_only,max(seq) ${old}
        GROUP BY type,workspace,plan_only
        ON CONFLICT DO UPDATE SET seq=max(seq,excluded.seq)`,
      before,
    );
    sql.exec("DELETE " + old, before);
  }
  // Store the first of several equal events at once and count the others.
  async recordRepeated(event: Event) {
    await this.arm();
    const { latencyMs: _, ...details } = event.details;
    // The actor of a denied sign-in is not verified, so it must not add keys.
    const key = JSON.stringify([
      event.action,
      event.target,
      details,
      ...(details.agent ? [event.actor] : []),
    ]);
    this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      if (details.agent) this.addAgentCall(event);
      if (
        sql
          .exec("UPDATE denials SET repeats=repeats+1 WHERE key=? RETURNING repeats", key)
          .toArray().length
      )
        return;
      const body = JSON.stringify({ ...event, details });
      sql.exec("INSERT INTO denials VALUES(?,?,0,?)", key, Date.now(), body);
      this.append(event);
    });
  }
  // Equal calls within a minute are one row. A hidden workspace and a missing
  // one are the same outcome here, so the count does not tell them apart either.
  // The target of a followed event is its type, so the workspace counts as well.
  private addAgentCall({ actor, at, action, target, details }: Event) {
    const { sql } = this.ctx.storage;
    const { agent, workspaceId, status } = details as {
      agent: string;
      workspaceId?: string;
      status: number;
    };
    const outcome = status === 200 ? "ok" : [403, 404].includes(status) ? "refused" : "failed";
    const call = [actor, agent, action.slice("agent.".length), target, outcome];
    const minuteAgo = new Date(Date.parse(at) - 60_000).toISOString();
    const same =
      "person=? AND agent=? AND tool=? AND target=? AND outcome=? AND started>? AND (outcome<>'ok' OR workspaceId IS ?)";
    if (
      sql
        .exec(
          `UPDATE agent_calls SET calls=calls+1,at=?
            WHERE rowid=(SELECT MAX(rowid) FROM agent_calls WHERE ${same}) RETURNING seq`,
          at,
          ...call,
          minuteAgo,
          workspaceId ?? null,
        )
        .toArray().length
    )
      return;
    // Each person has their own numbers, so these do not show what others do.
    sql.exec(
      `INSERT INTO agent_calls(person,agent,tool,target,outcome,workspaceId,started,at,seq)
        VALUES(?,?,?,?,?,?,?,?,(SELECT coalesce(MAX(seq),0)+1 FROM agent_calls WHERE person=?))`,
      ...call,
      workspaceId ?? null,
      at,
      at,
      actor,
    );
    // One busy agent does not push out what the agents of other people did.
    sql.exec(
      `DELETE FROM agent_calls WHERE person=? AND seq<=(SELECT seq FROM agent_calls
        WHERE person=? ORDER BY seq DESC LIMIT 1 OFFSET ${activity.rowsPerPerson})`,
      actor,
      actor,
    );
  }
  agentActivity(person: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.ctx.storage.sql
      .exec<AgentCall & { seq: number }>(
        `SELECT seq,agent,tool,target,workspaceId,outcome,at,calls FROM agent_calls
          WHERE person=? AND seq<? AND at>=? ORDER BY seq DESC LIMIT ${activity.page + 1}`,
        person,
        before,
        weekAgo(),
      )
      .toArray();
    return {
      calls: rows.slice(0, activity.page),
      next: rows.length > activity.page ? rows[activity.page - 1].seq : null,
    };
  }
  agentsLastUsed() {
    return this.ctx.storage.sql
      .exec<{ person: string; at: string }>(
        // A connection is recorded only if it was refused.
        "SELECT person,MAX(at) AS at FROM agent_calls WHERE at>=? AND tool<>'connect' GROUP BY person",
        weekAgo(),
      )
      .toArray();
  }
  // Rows arrive in order, so a few of the oldest are enough each time.
  private pruneAgentCalls() {
    this.ctx.storage.sql.exec(
      `DELETE FROM agent_calls WHERE at<?
        AND rowid IN (SELECT rowid FROM agent_calls ORDER BY rowid LIMIT 500)`,
      weekAgo(),
    );
  }
  private closeDenials() {
    this.ctx.storage.transactionSync(() => {
      for (const { repeats, body } of this.ctx.storage.sql
        .exec<{ repeats: number; body: string }>(
          "DELETE FROM denials WHERE started<=? RETURNING repeats,body",
          Date.now() - 60000,
        )
        .toArray()) {
        if (!repeats) continue;
        const event = JSON.parse(body) as Event;
        this.append({
          ...event,
          id: id("evt"),
          at: new Date().toISOString(),
          details: { ...event.details, repeats },
        });
      }
    });
  }
  async begin(event: Event) {
    await this.arm();
    this.ctx.storage.sql.exec(
      "INSERT INTO intents VALUES(?,?,?)",
      event.id,
      Date.now(),
      JSON.stringify(event),
    );
  }
  finish(
    eventId: string,
    result: number | CredentialOutcome | "unknown",
    permission?: string,
    change?: string,
  ) {
    this.ctx.storage.transactionSync(() => {
      const [row] = this.ctx.storage.sql
        .exec<{ body: string }>("DELETE FROM intents WHERE event_id=? RETURNING body", eventId)
        .toArray();
      if (!row) return;
      const event = JSON.parse(row.body) as Event;
      if (typeof result === "object") {
        const { action, ...details } = result;
        event.action = action;
        Object.assign(event.details, details);
      } else {
        event.details.status = result;
        if (permission) event.details.permission = permission;
        if (change) event.details.change = change;
      }
      this.append(event);
    });
  }
  async record(event: Event) {
    const { sql, kv } = this.ctx.storage;
    await this.arm();
    if (event.id.includes(".")) {
      // Producers replay these IDs until acknowledged. Once a batch is
      // archived, its receipts live as long as the events, outside SQLite.
      for (;;) {
        if (sql.exec("SELECT 1 FROM pending WHERE event_id=?", event.id).toArray().length) return;
        const archived = kv.get<number>("archived");
        const receipt = await getObject(this.env, this.env.AUDIT_BUCKET, receiptKey(event.id));
        if (receipt) {
          if (new TextDecoder().decode(receipt) !== event.id) throw Error("Audit receipt mismatch");
          return;
        }
        if (kv.get<number>("archived") !== archived) continue;
        if (sql.exec("SELECT 1 FROM pending WHERE event_id=?", event.id).toArray().length) return;
        break;
      }
    }
    this.ctx.storage.transactionSync(() => this.append(event));
    await this.arm();
  }
  async alarm() {
    const { sql, kv } = this.ctx.storage;
    // An interrupted HTTP request may have committed. Preserve that fact
    // without guessing an outcome or retaining a token, payload or query.
    for (const row of sql
      .exec<{ event_id: string }>(
        "SELECT event_id FROM intents WHERE started<=? LIMIT 100",
        Date.now() - 300000,
      )
      .toArray())
      this.finish(row.event_id, "unknown");
    this.closeDenials();
    this.pruneAgentCalls();
    this.pruneRunEvents();
    const unsettled = () =>
      sql.exec("SELECT 1 FROM intents UNION ALL SELECT 1 FROM denials LIMIT 1").toArray().length >
      0;
    if (unsettled()) await this.ctx.storage.setAlarm(Date.now() + 5000);
    const next = (kv.get<number>("archived") ?? 0) + 1;
    const high =
      kv.get<number>("sealed") ??
      Math.min((kv.get<number>("start") ?? 0) + 100, kv.get<number>("last") ?? 0);
    if (!high) return;
    const rows = sql
      .exec<{ body: string; event_id: string }>(
        "SELECT body,event_id FROM pending WHERE seq<=? ORDER BY seq DESC",
        high,
      )
      .toArray();
    if (!rows.length) return;
    kv.put("sealed", high);
    // Schedule before I/O so an extended outage survives alarm retry exhaustion.
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    const bytes = new TextEncoder().encode("[" + rows.map((r) => r.body).join(",") + "]");
    await putObject(this.env, this.env.AUDIT_BUCKET, objectKey(next), bytes);
    for (const { event_id } of rows) {
      if (event_id.includes("."))
        await putObject(
          this.env,
          this.env.AUDIT_BUCKET,
          receiptKey(event_id),
          encoder.encode(event_id),
        );
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM pending WHERE seq<=?", high);
      kv.put("archived", next);
      kv.put("start", high);
      kv.delete("sealed");
    });
    if ((kv.get<number>("last") ?? 0) > high) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else if (unsettled()) await this.ctx.storage.setAlarm(Date.now() + 5000);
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
    await requirePermission(c, "audit:read");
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

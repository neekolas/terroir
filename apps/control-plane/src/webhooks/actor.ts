import {
  EventsError,
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type DeliveryStatus,
  type WebhookSubscriptionRecord,
} from "@modelcontextprotocol/server/ext/events";
import { DurableObject } from "cloudflare:workers";
import { openSecret, sealSecret } from "../artifacts";
import { recordAgentCall, type RunEventType } from "../events";
import { occurrence, visibleEvents, type Filter } from "../mcp/feed";
import type { Env, Principal } from "../platform";
import { listedHost, post, sign } from "./post";

type Webhook = {
  id: string;
  person: string;
  agent: string;
  type: RunEventType;
  args: string;
  filter: string;
  host: string;
  // The full address and the signing secret. An address can hold a token too.
  sealed: string;
  created: number;
  expires: number;
  // The place in the list of run events, a number of the audit log.
  position: number;
  failures: number;
  retry_at: number;
  delivered_at: number | null;
  // A status code or a kind of failure, until the next success.
  error: string | null;
};
type Target = Pick<WebhookSubscriptionRecord, "url" | "secret" | "previousSecret">;

export const lifetimeMs = 60 * 60_000;
const perPerson = 20;
const newPerMinute = 30;
// After the last wait, sending pauses until the agent renews the webhook.
const waits = [5_000, 30_000, 120_000, 300_000];
// A lost signal delays an event until the next check, and never loses it.
const checkMs = 60_000;
// Many changes at once cause one check.
const pauseMs = 1_000;
// Cloudflare makes a seventh request wait, and that would use up its time limit.
const requests = 5;
const requestsPerPerson = 2;
// Both secrets sign for this long after a change, as in the SDK.
const changeoverMs = 5 * 60_000;

const context = (id: string) => "agent-webhook:" + id;
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
const paused = ({ failures }: Webhook) => failures > waits.length;
// The person behind it. Each check reads what they and their agents may do now.
const principal = ({ person, agent }: Webhook): Principal => ({
  kind: "agent",
  id: person,
  name: person,
  owner: false,
  scope: "access:0",
  agent,
});
function category(error: string | null): DeliveryStatus["lastError"] {
  if (!error) return null;
  const status = Number(error);
  if (!status) return error === "timeout" ? "timeout" : "connection_refused";
  return status >= 500 ? "http_5xx" : "http_4xx";
}

// Keeps the webhooks of all agents and sends to them. The SDK checks and
// confirms a new webhook. alarm() starts each check. A webhook has at most one
// at a time, so its events stay in order, and a slow receiver holds up nobody
// but its own person.
export class AgentWebhooksDO extends DurableObject<Env> {
  private minute = 0;
  private added = new Map<string, number>();
  // After a restart both are empty, and every webhook is checked at once.
  private due = new Map<string, number>();
  private running = new Map<string, string>();
  private signaled = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS webhooks(id TEXT PRIMARY KEY, person TEXT NOT NULL, agent TEXT NOT NULL, type TEXT NOT NULL, args TEXT NOT NULL, filter TEXT NOT NULL, host TEXT NOT NULL, sealed TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, position INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, error TEXT)",
    );
  }
  private rows(where: string, ...params: SqlStorageValue[]) {
    return this.ctx.storage.sql
      .exec<Webhook>("SELECT * FROM webhooks WHERE " + where, ...params)
      .toArray();
  }
  private async open({ id, sealed }: Webhook) {
    return JSON.parse(await openSecret(this.env, context(id), sealed)) as Target;
  }
  private seal({ id, url, secret, previousSecret }: WebhookSubscriptionRecord) {
    const target: Target = { url, secret, previousSecret };
    return sealSecret(this.env, context(id), JSON.stringify(target));
  }

  // Each request to add a webhook sends one to the address, so limit them.
  admit(person: string) {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.minute) this.added.clear();
    this.minute = minute;
    const count = (this.added.get(person) ?? 0) + 1;
    this.added.set(person, count);
    return count <= newPerMinute;
  }
  async load(id: string, person: string) {
    const [webhook] = this.rows("id=? AND person=?", id, person);
    if (!webhook) return null;
    const { type, created, expires } = webhook;
    const args = JSON.parse(webhook.args) as { workspace?: string };
    const filter = JSON.parse(webhook.filter) as Filter;
    const target = await this.open(webhook);
    return { ...target, id, person, type, args, filter, createdAt: created, expiresAt: expires };
  }
  async add(
    record: WebhookSubscriptionRecord,
    agent: Principal,
    filter: Filter,
    position: number,
  ): Promise<"added" | "full"> {
    const { id, name, arguments: args, url, createdAt, expiresAt } = record;
    const sealed = await this.seal(record);
    // Two processes of an agent can add the same webhook at the same moment.
    const [other] = this.rows("id=? AND person=? AND expires>?", id, agent.id, Date.now());
    if (other) {
      const { secret } = await this.open(other);
      const previousSecret = { secret, expiresAt: Date.now() + changeoverMs };
      const both = secret === record.secret ? record : { ...record, previousSecret };
      if (await this.renew(both, position)) return "added";
      return this.add(record, agent, filter, position);
    }
    if (this.rows("person=? AND id<>?", agent.id, id).length >= perPerson) return "full";
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO webhooks(id,person,agent,type,args,filter,host,sealed,created,expires,position)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      agent.id,
      agent.agent!,
      name,
      JSON.stringify(args),
      JSON.stringify(filter),
      new URL(url).host,
      sealed,
      createdAt,
      expiresAt,
      position,
    );
    try {
      await this.record(this.rows("id=?", id)[0], "webhook_added");
      await this.check(id);
    } catch (e) {
      this.drop(id, createdAt);
      throw e;
    }
    return "added";
  }
  // Starts paused sending again and keeps the place, unless `from` is before it.
  // Returns how it went so far.
  async renew(record: WebhookSubscriptionRecord, from = Number.MAX_SAFE_INTEGER) {
    const { id, principal: person, expiresAt } = record;
    const sealed = await this.seal(record);
    const [webhook] = this.rows("id=? AND person=?", id, person);
    if (!webhook) return null;
    this.ctx.storage.sql.exec(
      "UPDATE webhooks SET sealed=?,expires=?,position=min(position,?),failures=0,retry_at=0 WHERE id=?",
      sealed,
      expiresAt,
      from,
      id,
    );
    await this.check(id);
    const { position, delivered_at: delivered, error } = webhook;
    const deliveryStatus: DeliveryStatus = {
      active: !paused(webhook),
      lastDeliveryAt: iso(delivered),
      lastError: category(error),
    };
    return { cursor: String(position), deliveryStatus };
  }
  list(person: string) {
    return this.rows("person=? AND expires>? ORDER BY created", person, Date.now()).map((row) => {
      const { workspaceId, skipPlanOnly } = JSON.parse(row.filter) as Filter;
      return {
        id: row.id,
        host: row.host,
        agent: row.agent,
        type: row.type,
        workspaceId,
        skipPlanOnly,
        state: paused(row) ? "paused" : row.failures ? "retrying" : "active",
        error: row.error,
        deliveredAt: iso(row.delivered_at),
      } as const;
    });
  }
  // The agent canceled it. It does not need to be told.
  async cancel(id: string, person: string) {
    const [webhook] = this.rows("id=? AND person=?", id, person);
    return !!webhook && this.end(webhook, "canceled");
  }
  async remove(id: string, person: string) {
    const [webhook] = this.rows("id=? AND person=?", id, person);
    if (!webhook || !(await this.end(webhook, "removed"))) return false;
    this.ctx.waitUntil(
      this.farewell(webhook, "forbidden", "Removed in Terroir").catch((e) =>
        console.error("Webhook not told", (e as Error).name),
      ),
    );
    return true;
  }
  // An admin took the host off the list. Nothing is sent there any more.
  async endHost(host: string) {
    for (const webhook of this.rows("host=?", host)) await this.end(webhook, "host");
  }

  // Something changed: a run, or what someone may do.
  async wake() {
    if (this.signaled > Date.now()) return;
    this.signaled = Math.max(Date.now(), this.signaled + pauseMs);
    for (const { id } of this.rows("1")) this.expect(id, this.signaled);
    await this.plan();
  }
  private check(id: string) {
    this.expect(id, Date.now());
    return this.plan();
  }
  private expect(id: string, at: number) {
    this.due.set(id, Math.min(at, this.due.get(id) ?? 0));
  }
  // The webhook that may start next, and when.
  private next() {
    const running = [...this.running.values()];
    if (running.length >= requests) return;
    const [first] = this.rows("1")
      .filter(({ id }) => !this.running.has(id))
      .filter(({ person }) => running.filter((p) => p === person).length < requestsPerPerson)
      .map(({ id, person }) => ({ id, person, at: this.due.get(id) ?? 0 }))
      .toSorted((a, b) => a.at - b.at);
    return first;
  }
  // Runs after every change to what is due or running, so the alarm never waits
  // for one that cannot start yet.
  private async plan() {
    const { storage } = this.ctx;
    if (!this.rows("1 LIMIT 1").length) return storage.deleteAlarm();
    const now = Date.now();
    await storage.setAlarm(Math.max(now, Math.min(this.next()?.at ?? Infinity, now + checkMs)));
  }
  override async alarm() {
    // Set the next check before any I/O, so that it survives an outage.
    await this.ctx.storage.setAlarm(Date.now() + checkMs);
    for (let next; (next = this.next()) && next.at <= Date.now();) this.start(next);
    await this.plan();
  }
  private start({ id, person }: { id: string; person: string }) {
    this.running.set(id, person);
    this.due.set(id, Infinity);
    const work = this.deliver(id)
      .catch((e) => {
        console.error("Webhook check failed", (e as Error).name);
        return Infinity;
      })
      .then((at) => {
        const now = Date.now();
        this.running.delete(id);
        // Behind all others that wait already.
        this.expect(id, Math.min(Math.max(at, now), now + checkMs));
        if (!this.rows("id=?", id).length) this.due.delete(id);
        return this.plan();
      });
    this.ctx.waitUntil(work);
  }
  // Sends the next event and returns when it has to run again, 0 for at once.
  private async deliver(id: string): Promise<number> {
    const [webhook] = this.rows("id=?", id);
    if (!webhook) return Infinity;
    if (webhook.expires <= Date.now()) {
      await this.end(webhook, "expired");
      return 0;
    }
    // Everything that can end a webhook is read again before every request.
    const target = await this.open(webhook);
    if (!(await listedHost(this.env, target.url))) {
      await this.end(webhook, "host");
      return Infinity;
    }
    const agent = principal(webhook);
    const filter = JSON.parse(webhook.filter) as Filter;
    const { type, position } = webhook;
    const page = await visibleEvents(this.env, agent, type, filter, String(position), 1, true);
    if ("refused" in page) {
      // It keeps its place until the person opens Terroir again.
      if (page.refused === "sign-in") return Infinity;
      const kind = page.refused === "agent" ? "forbidden" : "notFound";
      if (await this.end(webhook, "access"))
        await this.farewell(webhook, kind, "Access has ended", target);
      return Infinity;
    }
    if (paused(webhook)) return Infinity;
    if (webhook.retry_at > Date.now()) return webhook.retry_at;
    const [event] = page.events;
    let message: { key: string; body: object; position: number };
    if (page.truncated) {
      // Some events are gone. The agent has to look for itself.
      const cursor = String(page.start);
      const key = `gap_${webhook.created}_${cursor}`;
      message = { key, body: { type: "gap", cursor }, position: page.start };
    } else if (event) {
      const { seq } = event;
      const body = { ...occurrence(event), name: type, cursor: String(seq) };
      message = { key: String(seq), body, position: seq };
    } else {
      this.move(webhook, Number(page.cursor));
      return Infinity;
    }
    await recordAgentCall(this.env, agent, "events", type, {
      status: 200,
      workspaceId: filter.workspaceId,
    });
    const error = await this.send(webhook, target, message.key, message.body);
    // A receiver that answers 410 or 413 never wants this one.
    if (!error || ["410", "413"].includes(error)) {
      this.move(webhook, message.position, { error });
      return 0;
    }
    const retryAt = Date.now() + (waits[webhook.failures] ?? 0);
    // Nothing to note if the agent renewed or canceled it in the meantime.
    this.ctx.storage.sql.exec(
      "UPDATE webhooks SET failures=failures+1,retry_at=?,error=? WHERE id=? AND created=? AND expires=?",
      retryAt,
      error,
      id,
      webhook.created,
      webhook.expires,
    );
    return retryAt;
  }
  private move(webhook: Webhook, to: number, sent?: { error: string | null }) {
    const { id, created, position, delivered_at } = webhook;
    this.ctx.storage.sql.exec(
      `UPDATE webhooks SET position=?,failures=0,retry_at=0,delivered_at=?,error=?
        WHERE id=? AND created=? AND position=?`,
      to,
      sent && !sent.error ? Date.now() : delivered_at,
      sent ? sent.error : webhook.error,
      id,
      created,
      position,
    );
  }
  // Returns why it failed. No answer is worth reading here.
  private async send(webhook: Webhook, target: Target, key: string, content: object) {
    const { url, secret, previousSecret } = target;
    const messageId = `msg_${webhook.id}_${key}`;
    const body = JSON.stringify(content);
    const at = Math.floor(Date.now() / 1000);
    const secrets = [secret];
    if (previousSecret && previousSecret.expiresAt > Date.now())
      secrets.push(previousSecret.secret);
    const signatures = await Promise.all(secrets.map((key) => sign(key, messageId, at, body)));
    const headers = {
      "Content-Type": "application/json",
      "webhook-id": messageId,
      "webhook-timestamp": String(at),
      "webhook-signature": signatures.join(" "),
      [WEBHOOK_SUBSCRIPTION_ID_HEADER]: webhook.id,
    };
    const outcome = await post(this.env, url, headers, body, false);
    if ("error" in outcome) return outcome.error;
    const { status } = outcome;
    return status >= 200 && status < 300 ? null : String(status);
  }
  private record(webhook: Webhook, tool: "webhook_added" | "webhook_ended", reason?: string) {
    const { workspaceId } = JSON.parse(webhook.filter) as Filter;
    return recordAgentCall(this.env, principal(webhook), tool, webhook.host, {
      status: 200,
      workspaceId,
      reason,
    });
  }
  private drop(id: string, created: number, expires = Number.MAX_SAFE_INTEGER) {
    const { sql } = this.ctx.storage;
    return !!sql
      .exec(
        "DELETE FROM webhooks WHERE id=? AND created=? AND expires<=? RETURNING id",
        id,
        created,
        expires,
      )
      .toArray().length;
  }
  // True only for the call that really ended it.
  private async end(webhook: Webhook, reason: string) {
    const { id, created, expires } = webhook;
    await this.record(webhook, "webhook_ended", reason);
    // The agent can renew it until the last moment.
    return this.drop(id, created, reason === "expired" ? expires : undefined);
  }
  // One last message. post() still refuses a host that is no longer listed.
  private async farewell(
    webhook: Webhook,
    kind: "forbidden" | "notFound",
    message: string,
    target?: Target,
  ) {
    const { code } = new EventsError(kind, message);
    const body = { type: "terminated", error: { code, message } };
    // The same webhook can be added again later, and end again.
    const key = "terminated_" + webhook.created;
    await this.send(webhook, target ?? (await this.open(webhook)), key, body);
  }
}

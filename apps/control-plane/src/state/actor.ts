import { openStreamedObject } from "../artifacts";
import { discardScratch } from "./stream";
import { audit } from "../events";
import { id, type Principal, type Row, type Env } from "../platform";
import type { Page } from "../runs/references";
import { Admission, sameActor } from "./admission";
import {
  fetchMetadata,
  metadataKey,
  indexKey,
  rawKey,
  saveJson,
  type StateHead,
  type Ticket,
  type WritingTicket,
  type Evidence,
  rejection,
} from "./snapshot";

export type Reservation = Pick<
  Ticket,
  "workspaceId" | "actor" | "serial" | "lineage" | "md5" | "outputsHash" | "force" | "runId"
> &
  (
    | { receiptId: null; expectedGeneration: string; maintenance?: never; checkpoint?: never }
    | {
        receiptId: string;
        checkpoint: Evidence;
        expectedGeneration: string;
        expectedHeadId: string | null;
        lockId: string;
        maintenance?: never;
      }
    | {
        receiptId: null;
        checkpoint?: never;
        maintenance: { expectedHeadId: string | null; adoptReceiptId: string | null };
      }
  );
type AbortedUpload = Pick<StateHead, "workspaceId" | "id" | "sha256">;
type VersionRef = { id: string; ordinal: number };
type ConfigurationHeads = {
  reserved: number;
  current?: VersionRef;
  available?: VersionRef;
  // Complete only if its plan covered the whole configuration. Older records lack
  // the flag and the run.
  applied?: VersionRef & { complete?: boolean; runId?: string };
};
type ConfigurationChange = VersionRef &
  (
    | { type: "created" | "uploaded" }
    | { type: "applied"; runId: string; receiptId: string; complete: boolean }
  );
const TTL = 900_000;
const pending = (id: string) => "pending:" + id;
const displaced = (id: string) => "displaced:" + id;
// Released with the receipt's other recovery references. A retried POST
// for displaced bytes may finish staging, but can never compete again.
const displacedKey = (receipt: string, sha256: string) => `recovery:${receipt}:displaced:${sha256}`;
const outbox = (id: string) => "outbox:" + id;
const refused = "state:refused";
const publishing = "state:publishing";
const recoveryFailure = "Recovered after a failed checkpoint";

// The declaration locates a candidate replay within one lock. It never
// authorizes a PUT. Both upload paths still compare the actual SHA-256.
function declaration(input: Reservation | Ticket) {
  return JSON.stringify([
    input.serial,
    input.lineage,
    input.md5,
    input.outputsHash,
    input.force,
    input.runId,
  ]);
}

export class WorkspaceDO extends Admission {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS state_requests(declaration TEXT PRIMARY KEY,id TEXT NOT NULL)",
    );
  }
  configurationHeads(): ConfigurationHeads {
    return this.kv.get<ConfigurationHeads>("configurations") ?? { reserved: 0 };
  }
  reserveConfiguration() {
    // Establish creation order before the first object write, even for two
    // uploads in the same millisecond. A failed reservation burns its slot.
    const heads = this.configurationHeads();
    heads.reserved++;
    this.kv.put("configurations", heads);
    return heads.reserved;
  }
  // A lost RPC response must leave the list and workspace relationship in sync.
  indexConfiguration(expected: number, page: Page, ordinaryOrdinal: number | null) {
    return this.tx(() => {
      if (!this.compareAndSet("index:configurations", expected, page)) return false;
      if (ordinaryOrdinal !== null)
        this.recordConfiguration({ type: "created", id: page.ids[0], ordinal: ordinaryOrdinal });
      return true;
    });
  }
  recordConfiguration(change: ConfigurationChange) {
    const heads = this.configurationHeads();
    const { id, ordinal } = change;
    if (!(ordinal > 0 && ordinal <= heads.reserved)) throw new Error("Invalid configuration slot");
    if (change.type === "applied") {
      const writer = this.slot(change.receiptId);
      if (
        writer?.state !== "dispatched" ||
        writer.phase !== "apply" ||
        writer.runId !== change.runId
      )
        throw new Error("Configuration commit requires the active apply");
      // Applying an older plan can change the drift baseline, but may not
      // roll back the public workspace relationship or implicit run input.
      heads.applied = { id, ordinal, complete: change.complete, runId: change.runId };
    }
    if (ordinal > (heads.current?.ordinal ?? 0)) heads.current = { id, ordinal };
    if (change.type !== "created" && ordinal > (heads.available?.ordinal ?? 0))
      heads.available = { id, ordinal };
    this.kv.put("configurations", heads);
  }
  // Project state, lock and run activity from one actor turn.
  overview(includeRuns: boolean) {
    const runs = includeRuns ? this.readRecord<Page>("index:runs").value : null;
    return {
      ...this.stateInfo(),
      activity: includeRuns
        ? {
            runId: runs?.ids[0] ?? null,
            runCount: runs?.total ?? 0,
            configurationId: this.configurationHeads().current?.id ?? null,
          }
        : null,
    };
  }
  deploymentBlocker(): { reason: string; runId?: string } | null {
    const runner = this.sql
      .exec<{ runId: string; phase: string }>(
        "SELECT runId,phase FROM admission WHERE state IN ('dispatched','closing') ORDER BY position LIMIT 1",
      )
      .toArray()[0];
    if (runner) return { reason: runner.phase, runId: runner.runId };
    const recovery = this.recovery();
    if (recovery && !recovery.stopped) return { reason: "awaiting-stop", runId: recovery.runId };
    const lock = this.holder;
    if (lock) return { reason: this.hasPending(lock.generation) ? "state-upload" : "state-lock" };
    return this.kv.get(publishing) ? { reason: "publication" } : null;
  }
  lock(actor: Principal, reason: string) {
    return this.guardAdmission((draining) =>
      this.tx(() => {
        if (draining || this.busy()) return false;
        this.holder = { holder: actor, reason, generation: id("lock"), receiptId: null };
        return true;
      }),
    );
  }
  private hasPending(generation: string) {
    for (const [, ticket] of this.kv.list<Ticket>({ prefix: "pending:" })) {
      if (ticket.generation === generation && ticket.expires > Date.now()) return true;
    }
    return false;
  }
  lockGeneration() {
    return this.holder?.generation ?? null;
  }
  // tfe_workspace_run treats one particular error as successful destruction.
  // Decide on a single actor turn, including pending and historical evidence.
  async canSkipEmptyDestroy(ws: string) {
    // An interrupted reservation can leave a manifest, archive or key envelope.
    // Check R2 first. A concurrent reservation marks the index before any
    // upload, so the final actor turn also covers races with this listing.
    const prior = await this.env.ARTIFACTS_BUCKET.list({ prefix: `config/${ws}/`, limit: 1 });
    if (prior.truncated || prior.objects.length) return false;
    return this.guardAdmission(
      (draining) =>
        !draining &&
        !this.busy() &&
        !this.current &&
        this.generation() === 0 &&
        !this.kv.get(refused) &&
        ![...this.kv.list({ prefix: "pending:", limit: 1 })].length &&
        !this.hasRecord("index:configurations") &&
        !this.hasRecord("index:runs") &&
        !this.hasRecord("configuration-publications") &&
        !this.kv.get("configurations"),
    );
  }
  unlock(actor: Principal, force: boolean, expectedGeneration: string | null) {
    return this.tx(() => {
      const lock = this.holder;
      if (lock?.receiptId || (!lock && this.stateInfo().holder)) return "Run";
      if (!lock || lock.generation !== expectedGeneration) return "conflict";
      if (!force && !sameActor(lock.holder, actor))
        return lock.holder.kind === "team" ? "Team" : "User";
      if (this.blocked || (!force && this.hasPending(lock.generation))) return "pending";
      this.sql.exec("DELETE FROM state_requests");
      this.holder = null;
      return "ok";
    });
  }
  backendLock(receiptId: string, actor: Principal, info: Row) {
    return this.tx(() => {
      if (!this.livePhase(actor.id, "apply", receiptId)) return { denied: true };
      const lock = this.holder;
      if (lock) {
        if (lock.receiptId === receiptId && lock.info?.ID === info.ID) return { denied: false };
        return { denied: false, conflict: lock.info ?? { ID: lock.generation, Info: lock.reason } };
      }
      if (this.blocked) return { denied: true };
      this.holder = {
        holder: actor,
        reason: "Terraform apply",
        generation: id("lock"),
        info,
        receiptId,
      };
      return { denied: false };
    });
  }
  ownsLock(receiptId: string, lockId: string, generation: string | null) {
    const lock = this.holder;
    return (
      !!this.liveReceipt(receiptId, "apply") &&
      lock?.receiptId === receiptId &&
      lock.generation === generation &&
      lock.info?.ID === lockId
    );
  }
  backendUnlock(receiptId: string, lockId: string) {
    return this.tx(() => {
      const lock = this.holder;
      if (
        !this.liveReceipt(receiptId, "apply") ||
        !lock ||
        lock.receiptId !== receiptId ||
        lock.info?.ID !== lockId ||
        this.blocked ||
        this.hasPending(lock.generation)
      )
        return false;
      this.holder = null;
      return true;
    });
  }
  private async arm() {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + 30_000)
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
  }
  async scratch(ws: string) {
    await this.arm();
    const prefix = `state/${ws}/scratch/${crypto.randomUUID()}/`;
    this.kv.put("scratch:" + prefix, Date.now() + 2 * TTL);
    return prefix;
  }
  forgetScratch(prefix: string) {
    this.kv.delete("scratch:" + prefix);
  }
  async reserveRecovery(ws: string, actor: Principal, receiptId: string, evidence: Evidence) {
    await this.arm();
    return this.tx(() => {
      if (!this.canStage(actor.id, receiptId)) return null;
      const old = this.kv.get<string | null>(displacedKey(receiptId, evidence.sha256));
      if (old) return this.kv.get<WritingTicket>(displaced(old)) ?? { publishedId: old };
      const staged = this.kv.get<string>(`recovery:${receiptId}:${evidence.sha256}`);
      if (staged) return { publishedId: staged };
      for (const [, prior] of this.kv.list<Ticket>({ prefix: "pending:" })) {
        if (
          prior.recoveryOnly &&
          prior.receiptId === receiptId &&
          prior.writing?.sha256 === evidence.sha256
        )
          return prior;
      }
      const ticket: Ticket = {
        id: id("sv-" + ws),
        workspaceId: ws,
        actor,
        runId: actor.id,
        receiptId,
        expectedHeadId: this.current?.id ?? null,
        generation: id("recovery"),
        expires: Date.now() + TTL,
        maintenance: false,
        force: false,
        recoveryOnly: true,
        state: "writing",
        md5: evidence.md5,
        serial: evidence.serial,
        lineage: evidence.lineage,
        outputsHash: null,
        writing: evidence,
      };
      this.kv.put(pending(ticket.id), ticket);
      return ticket;
    });
  }
  private displace(prior: Ticket, next: Ticket) {
    // Only validated bytes from the same live apply can prove progress.
    // Manual uploads and declarations without a body remain exclusive.
    if (
      !next.receiptId ||
      next.force ||
      !next.writing ||
      !prior.writing ||
      prior.receiptId !== next.receiptId ||
      prior.expectedHeadId !== next.expectedHeadId ||
      prior.writing.lineage !== next.writing.lineage ||
      prior.writing.serial >= next.writing.serial ||
      rejection(next, next.writing, this.current)
    )
      return false;
    // Fence the old writer in the same transaction as its replacement.
    // Late bytes can still be staged. An absent body gets the usual
    // abort grace period. Keep this backlog off the reservation path.
    this.kv.delete(pending(prior.id));
    this.kv.put(displaced(prior.id), {
      ...prior,
      recoveryOnly: true,
      expires: Date.now(),
    } satisfies WritingTicket);
    this.kv.put(displacedKey(next.receiptId, prior.writing.sha256), prior.id);
    return true;
  }
  async reserve(input: Reservation): Promise<Ticket | null> {
    // Arm recovery before making a reservation visible. It survives eviction
    // even if the client disappears during the subsequent object write.
    await this.arm();
    const reserve = () =>
      this.tx(() => {
        if (this.blocked) return null;
        if (input.maintenance) {
          const recovery = this.recovery();
          if (
            (recovery &&
              (!recovery.stopped || recovery.receiptId !== input.maintenance.adoptReceiptId)) ||
            (this.current?.id ?? null) !== input.maintenance.expectedHeadId ||
            this.holder ||
            this.writer
          )
            return null;
          this.holder = {
            generation: id("maintenance"),
            holder: input.actor,
            reason: "State recovery",
            receiptId: null,
            expires: Date.now() + TTL,
          };
        }
        const lock = this.holder;
        if (!lock || !sameActor(lock.holder, input.actor) || lock.receiptId !== input.receiptId)
          return null;
        if (!input.maintenance && (lock.expires || input.expectedGeneration !== lock.generation))
          return null;
        if (
          input.receiptId !== null &&
          (!this.liveReceipt(input.receiptId, "apply") ||
            lock.info?.ID !== input.lockId ||
            input.expectedHeadId !== (this.current?.id ?? null) ||
            this.kv.get(displacedKey(input.receiptId, input.checkpoint.sha256)) !== undefined)
        )
          return null;
        const request = declaration(input);
        const previous =
          input.receiptId || input.maintenance
            ? undefined
            : this.sql
                .exec<{ id: string }>("SELECT id FROM state_requests WHERE declaration=?", request)
                .toArray()[0];
        const { checkpoint, ...fields } = input;
        const ticket: Ticket = {
          ...fields,
          ...(checkpoint ? { state: "writing", writing: checkpoint } : { state: "pending" }),
          id: previous?.id ?? id("sv-" + input.workspaceId),
          generation: lock.generation,
          expectedHeadId: this.current?.id ?? null,
          expires: Date.now() + TTL,
          maintenance: !!input.maintenance,
          adoptReceiptId: input.maintenance?.adoptReceiptId,
        };
        // A repeat gets no pending row, so it cannot call finalize again.
        if (previous) return ticket;
        for (const [, prior] of this.kv.list<Ticket>({ prefix: "pending:" })) {
          if (prior.generation !== lock.generation || prior.expires <= Date.now()) continue;
          if (declaration(prior) === request) return prior;
          if (!this.displace(prior, ticket)) return null;
          break;
        }
        this.kv.put(pending(ticket.id), ticket);
        return ticket;
      });
    // Restores acquire their own writer lock. Normal uploads already hold one.
    return input.maintenance
      ? this.guardAdmission((draining) => (draining ? null : reserve()))
      : reserve();
  }
  ticket(stateId: string) {
    return (
      this.kv.get<Ticket>(pending(stateId)) ??
      this.kv.get<WritingTicket>(displaced(stateId)) ??
      null
    );
  }
  beginWrite(stateId: string, evidence: Evidence, actor: Principal) {
    return this.tx(() => {
      const ticket = this.ticket(stateId);
      if (!ticket || !sameActor(ticket.actor, actor)) return false;
      if (ticket.state === "writing") return ticket.writing.sha256 === evidence.sha256;
      this.kv.put(pending(stateId), {
        ...ticket,
        state: "writing",
        writing: evidence,
      } satisfies WritingTicket);
      return true;
    });
  }
  cancelUpload(stateId: string, actor: Principal) {
    this.tx(() => {
      const ticket = this.ticket(stateId);
      if (ticket?.state !== "pending" || !sameActor(ticket.actor, actor)) return;
      this.kv.delete(pending(stateId));
      if (ticket.maintenance && this.holder?.generation === ticket.generation) this.holder = null;
    });
  }
  private finalize(ticket: WritingTicket, decision: "authorized" | "revoked" | "expired") {
    const { actor, id, workspaceId, runId, receiptId, writing: evidence } = ticket;
    const lock = this.holder;
    const current = this.current;
    const recovery = this.recovery();
    const wasDisplaced = ticket.recoveryOnly && this.kv.delete(displaced(id));
    let failure: string | null;
    if (wasDisplaced) failure = "Superseded by a newer checkpoint";
    else if (ticket.recoveryOnly) failure = recoveryFailure;
    else if (decision === "expired") failure = "Upload expired";
    else if (decision === "revoked") failure = "Write authorization revoked";
    else if (
      !lock ||
      !sameActor(lock.holder, actor) ||
      lock.generation !== ticket.generation ||
      receiptId !== lock.receiptId ||
      (receiptId && !this.liveReceipt(receiptId, "apply")) ||
      (recovery && (!recovery.stopped || recovery.receiptId !== ticket.adoptReceiptId)) ||
      this.blocked
    )
      failure = "Write fence is no longer valid";
    else failure = rejection(ticket, evidence, current);
    const sequence = failure
      ? (this.kv.get<number>(refused) ?? 0) + 1
      : (current?.sequence ?? 0) + 1;
    const head: StateHead = {
      ...evidence,
      id,
      workspaceId,
      actor,
      receiptId,
      runId,
      sequence,
      failure,
      previousId: current?.id ?? null,
      key: rawKey(workspaceId, id),
      createdAt: new Date().toISOString(),
      maxSerial: Math.max(current?.maxSerial ?? 0, evidence.serial),
      outputsMatch: ticket.outputsHash === null || ticket.outputsHash === evidence.outputsHash,
    };
    if (failure) this.kv.put(refused, sequence);
    else {
      if (!ticket.maintenance && !receiptId)
        this.sql.exec(
          "INSERT INTO state_requests(declaration,id) VALUES(?,?)",
          declaration(ticket),
          id,
        );
      // Removing a sensitive mark does not prove that a provider purged
      // every copy. A rollback, import or new generation cannot undo this.
      this.kv.put("logs:protected", this.protectedLogs() || !!evidence.containsSensitive);
      this.kv.put("state:head", head);
      // Only an explicit adoption from the stopped receipt can cross the
      // recovery fence. Publication still blocks writers until its marker lands.
      if (recovery) this.resolveRecovery();
      this.kv.put(publishing, id);
    }
    if (ticket.recoveryOnly && !wasDisplaced && receiptId && this.canStage(actor.id, receiptId))
      this.kv.put(`recovery:${receiptId}:${evidence.sha256}`, id);
    this.kv.put(outbox(id), head);
    this.kv.delete(pending(id));
    if (ticket.maintenance && lock?.generation === ticket.generation) this.holder = null;
    return head;
  }
  async finishWrite(stateId: string, sha256: string, authorized: boolean) {
    await this.arm();
    const head = this.tx(() => {
      const ticket = this.ticket(stateId);
      if (!ticket?.writing || ticket.writing.sha256 !== sha256) return null;
      return this.finalize(ticket, authorized ? "authorized" : "revoked");
    });
    if (head) await this.publish(head);
    return head;
  }
  private async publish(head: StateHead) {
    const {
      workspaceId,
      id,
      serial,
      lineage,
      sha256,
      md5,
      key,
      previousId,
      sequence,
      createdAt,
      receiptId,
    } = head;
    await saveJson(this.env, metadataKey(workspaceId, id), head);
    await saveJson(this.env, indexKey(workspaceId, !!head.failure, sequence), head);
    if (!head.failure) {
      if (receiptId)
        await saveJson(this.env, `state/${workspaceId}/receipts/${receiptId}/${sha256}.json`, head);
      await saveJson(this.env, `state/${workspaceId}/${id}/commit.json`, {
        schema: 1,
        workspaceId,
        id,
        serial,
        lineage,
        sha256,
        md5,
        key,
        previousId,
        sequence,
        createdAt,
        receiptId,
      });
    }
    await audit(this.env, head.actor, head.failure ? "state.refused" : "state.committed", id, {
      eventId: id,
      workspaceId,
      serial,
      sha256,
      previousId,
      receiptId,
      runId: head.runId,
      failure: head.failure,
    });
    this.tx(() => {
      this.kv.delete(outbox(id));
      if (this.kv.get(publishing) === id) this.kv.delete(publishing);
    });
  }
  async version(ws: string, stateId: string) {
    const item = this.kv.get<StateHead>(outbox(stateId));
    if (item) {
      await this.publish(item);
      return item;
    }
    if (this.current?.id === stateId) return this.current;
    return fetchMetadata(this.env, metadataKey(ws, stateId));
  }
  async history(ws: string, staged: boolean, page: number, size: number) {
    const total = staged ? (this.kv.get<number>(refused) ?? 0) : (this.current?.sequence ?? 0);
    const start = total - (page - 1) * size;
    const hot = new Map<number, StateHead>();
    if (!staged && this.current) hot.set(this.current.sequence, this.current);
    for (const [, entry] of this.kv.list<StateHead>({ prefix: "outbox:" })) {
      if (!!entry.failure === staged) hot.set(entry.sequence, entry);
    }
    // Limit concurrent decryptions on deep pages. The head and unpublished
    // rows remain authoritative while older entries live only in R2.
    const items: StateHead[] = [];
    const count = Math.max(0, Math.min(start, size));
    const load = async (n: number) => {
      const version = hot.get(n) ?? (await fetchMetadata(this.env, indexKey(ws, staged, n)));
      if (!version) throw new Error("State history index unavailable");
      return version;
    };
    while (items.length < count) {
      const first = start - items.length;
      const width = Math.min(4, count - items.length);
      items.push(...(await Promise.all(Array.from({ length: width }, (_, i) => load(first - i)))));
    }
    return {
      total,
      items,
      markerPending: this.kv.get<string>(publishing),
      recovery: staged ? this.recovery() : null,
    };
  }
  async deferAuxFailure(key: string) {
    await this.arm();
    this.kv.put("aux-failure:" + key, true);
  }
  auxFailurePending(key: string) {
    return !!this.kv.get("aux-failure:" + key);
  }
  private async expire(ticket: Ticket) {
    if (ticket.expires > Date.now()) return;
    // Keep a grace period for authenticated uploads still receiving bytes.
    // An alarm can only stage evidence or record an abort, never promote it.
    if (!ticket.writing) {
      if (ticket.expires + TTL <= Date.now()) this.kv.delete(pending(ticket.id));
      return;
    }
    const object = await openStreamedObject(
      this.env,
      this.env.STATE_BUCKET,
      rawKey(ticket.workspaceId, ticket.id),
    );
    if (object) {
      await object.body.cancel();
      if (object.size !== ticket.writing.size || object.sha256 !== ticket.writing.sha256)
        throw new Error("State envelope mismatch");
      this.tx(() => {
        const latest = this.ticket(ticket.id);
        if (latest?.writing) this.finalize(latest, "expired");
      });
      return;
    }
    this.tx(() => {
      // The lookup yielded. Fence late PUTs and record the abort together,
      // only if another request has not already finished this upload.
      const latest = this.ticket(ticket.id);
      if (!latest?.writing || latest.expires + TTL > Date.now()) return;
      this.kv.delete(pending(latest.id));
      if (this.kv.delete(displaced(latest.id)) && latest.receiptId) {
        const key = displacedKey(latest.receiptId, latest.writing.sha256);
        // Both uploads might have failed. Until the receipt closes, an
        // identical POST can only stage fresh evidence for the older one.
        if (this.kv.get(key) === latest.id) this.kv.put(key, null);
      }
      this.kv.put("abort:" + latest.id, {
        workspaceId: latest.workspaceId,
        id: latest.id,
        sha256: latest.writing.sha256,
      } satisfies AbortedUpload);
    });
  }
  // Rotate bounded pages even when the first rows cannot make progress.
  // Failed work stays durable and the next alarm is armed before any I/O.
  private async visitPage<T>(prefix: string, work: (key: string, value: T) => Promise<void>) {
    const cursor = "state:cursor:" + prefix;
    const startAfter = this.kv.get<string>(cursor);
    const limit = 8;
    const keys = Array.from(this.kv.list({ prefix, startAfter, limit: limit + 1 }), ([key]) => key);
    if (keys.length > limit) {
      keys.pop();
      this.kv.put(cursor, keys[limit - 1]);
    } else if (startAfter) this.kv.delete(cursor);
    for (const key of keys) {
      // Earlier iterations may have yielded to a writer.
      const value = this.kv.get<T>(key);
      if (value !== undefined)
        await work(key, value).catch(() => console.warn("State maintenance deferred", prefix));
    }
  }
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    // The committed head gates all writers. Never queue it behind an older
    // refusal, an unavailable scratch object, or a failed optional view.
    const current = this.kv.get<string>(publishing);
    if (current) {
      const head = this.kv.get<StateHead>(outbox(current));
      if (!head) throw new Error("Missing state publication");
      await this.publish(head).catch(() => console.warn("State publication deferred"));
    }
    await this.visitPage<Ticket>("pending:", (_, ticket) => this.expire(ticket));
    await this.visitPage<WritingTicket>("displaced:", (_, ticket) => this.expire(ticket));
    await this.visitPage<StateHead>("outbox:", async (_, item) => {
      if (item.id !== current) await this.publish(item);
    });
    await this.visitPage<AbortedUpload>("abort:", async (name, { workspaceId, id, sha256 }) => {
      await saveJson(this.env, `state/${workspaceId}/${id}/abort.json`, {
        schema: 1,
        workspaceId,
        id,
        key: rawKey(workspaceId, id),
        sha256,
      });
      this.kv.delete(name);
    });
    await this.visitPage("aux-failure:", async (name) => {
      await saveJson(this.env, name.slice("aux-failure:".length), { failed: true });
      this.kv.delete(name);
    });
    await this.visitPage<number>("scratch:", async (key, expiry) => {
      if (expiry > Date.now()) return;
      await discardScratch(this.env, key.slice("scratch:".length));
      this.kv.delete(key);
    });
    if (
      !["aux-failure:", "scratch:", "abort:", "outbox:", "pending:", "displaced:"].some(
        (prefix) => [...this.kv.list({ prefix, limit: 1 })].length,
      )
    )
      await this.ctx.storage.deleteAlarm();
  }
}

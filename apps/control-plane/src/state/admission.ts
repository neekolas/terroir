import { Records } from "../records";
import type { Env, Principal, Row } from "../platform";
import type { StateHead } from "./snapshot";

export type Phase = "plan" | "apply";
type Slot = {
  runId: string;
  phase: Phase;
  receiptId: string;
  speculative: number;
  state: "waiting" | "granted" | "dispatched" | "closing" | "closed";
  tokenHash: string | null;
  expires: number;
  headId: string | null;
};
export interface Lock {
  generation: string;
  holder: Principal;
  reason: string;
  receiptId: string | null;
  info?: Row;
  expires?: number;
}
type Recovery = { receiptId: string; runId: string; headId: string | null; stopped: boolean };
type Retry = {
  receiptId: string;
  headId: string | null;
  retryId: string;
  generation: number;
};
const DAY = 86_400_000;
const HOLDER = "state:holder";
export function sameActor(a: Principal, b: Principal) {
  return a.id === b.id && a.kind === b.kind && a.tokenId === b.tokenId;
}

// Waiting calls poll the same row. Never expire a dispatched mutation into
// an available slot. Only explicit termination evidence can release it.
export class Admission extends Records {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS admission(
      position INTEGER PRIMARY KEY,receiptId TEXT NOT NULL UNIQUE,runId TEXT NOT NULL, phase TEXT NOT NULL,
      speculative INTEGER NOT NULL,state TEXT NOT NULL,tokenHash TEXT,expires INTEGER NOT NULL,headId TEXT
    ); CREATE INDEX IF NOT EXISTS admission_expiry ON admission(expires);
    CREATE INDEX IF NOT EXISTS admission_run ON admission(runId);
    CREATE INDEX IF NOT EXISTS admission_live ON admission(position) WHERE state!='closed' AND speculative=0;`);
  }
  protected get kv() {
    return this.ctx.storage.kv;
  }
  protected get sql() {
    return this.ctx.storage.sql;
  }
  protected tx<T>(fn: () => T) {
    return this.ctx.storage.transactionSync(fn);
  }
  protected get current() {
    return this.kv.get<StateHead>("state:head") ?? null;
  }
  protected get holder() {
    const lock = this.kv.get<Lock>(HOLDER);
    if (lock?.expires && lock.expires <= Date.now()) {
      this.kv.delete(HOLDER);
      return null;
    }
    return lock ?? null;
  }
  protected set holder(value: Lock | null) {
    if (value) this.kv.put(HOLDER, value);
    else this.kv.delete(HOLDER);
  }
  protected get blocked() {
    return !!(this.kv.get("state:deletion") || this.kv.get("state:publishing"));
  }
  private sweep() {
    const now = Date.now();
    this.sql.exec("DELETE FROM admission WHERE expires<=? AND state='closed'", now);
    this.sql.exec(
      `UPDATE admission SET state='closed',tokenHash=NULL,expires=?
      WHERE expires<=? AND (state IN ('waiting','granted') OR phase='plan') AND state!='closed'`,
      now + 30 * DAY,
      now,
    );
  }
  protected get active() {
    this.sweep();
    return this.sql
      .exec<Slot>(
        "SELECT * FROM admission WHERE state!='closed' AND speculative=0 ORDER BY position LIMIT 1",
      )
      .toArray()[0];
  }
  protected slot(receiptId: string) {
    return this.sql.exec<Slot>("SELECT * FROM admission WHERE receiptId=?", receiptId).toArray()[0];
  }
  head() {
    return this.current;
  }
  // An apply may change infrastructure without ever publishing a new head.
  // Pin this counter as well as the state version when admitting a run.
  generation() {
    return this.kv.get<number>("state:generation") ?? 0;
  }
  recovery() {
    return this.kv.get<Recovery>("state:uncertain") ?? null;
  }
  busy() {
    return !!(this.holder || this.blocked || this.recovery() || this.active);
  }
  stateInfo() {
    const lock = this.holder;
    const active = this.active;
    const running = active && active.state !== "waiting";
    const runner: Principal | null = running
      ? { kind: "executor", id: active.runId, name: "Terraform", owner: false }
      : null;
    return {
      head: this.current,
      locked: !!(lock || running || this.blocked || this.recovery()),
      holder: lock?.holder ?? runner,
      reason:
        lock?.reason ??
        (this.recovery() ? "Apply outcome uncertain" : running ? "Run in progress" : null),
      markerPending: !!this.kv.get("state:publishing"),
    };
  }
  beginDelete(safe: boolean, token: string) {
    return this.tx(() => {
      if (this.kv.get("state:deletion") === token) return null;
      if (this.holder) return "Workspace is locked.";
      if (
        this.busy() ||
        this.sql.exec("SELECT 1 FROM admission WHERE state!='closed' LIMIT 1").toArray().length
      )
        return "Workspace is being processed.";
      if (safe && this.current?.resourceCount) return "Workspace still has resources.";
      this.kv.put("state:deletion", token);
      return null;
    });
  }
  abortDelete(token: string) {
    if (this.kv.get("state:deletion") === token) this.kv.delete("state:deletion");
  }
  admit(
    runId: string,
    phase: Phase,
    receiptId: string,
    speculative = false,
  ): "granted" | "waiting" | "closed" {
    return this.tx(() => {
      if (this.kv.get("state:deletion") || (speculative && phase !== "plan")) return "closed";
      this.sweep();
      this.sql.exec(
        "INSERT OR IGNORE INTO admission(receiptId,runId,phase,speculative,state,expires) VALUES(?,?,?,?,'waiting',?)",
        receiptId,
        runId,
        phase,
        +speculative,
        Date.now() + DAY,
      );
      const item = this.slot(receiptId);
      if (
        item.runId !== runId ||
        item.phase !== phase ||
        item.speculative !== +speculative ||
        item.state === "closed" ||
        item.state === "closing"
      )
        return "closed";
      if (item.state === "dispatched") return "granted";
      const granted =
        speculative ||
        (!this.holder && !this.blocked && !this.recovery() && this.active?.receiptId === receiptId);
      const state = granted ? "granted" : "waiting";
      this.sql.exec(
        "UPDATE admission SET state=?,expires=max(expires,?) WHERE receiptId=?",
        state,
        Date.now() + DAY,
        receiptId,
      );
      return state;
    });
  }
  transfer(runId: string, planReceiptId: string, applyReceiptId: string) {
    return this.tx(() => {
      const prior = this.slot(applyReceiptId);
      if (prior)
        return (
          prior.runId === runId &&
          prior.phase === "apply" &&
          prior.state === "granted" &&
          this.slot(planReceiptId)?.state === "closed"
        );
      const plan = this.liveReceipt(planReceiptId, "plan");
      if (plan?.runId !== runId || plan.speculative || this.active?.receiptId !== planReceiptId)
        return false;
      // Preserve position (and thus FIFO position) and tombstone the old receipt.
      this.sql.exec(
        "UPDATE admission SET receiptId=?,phase='apply',state='granted',tokenHash=NULL,expires=? WHERE receiptId=?",
        applyReceiptId,
        Date.now() + 7 * DAY + 300_000,
        planReceiptId,
      );
      this.sql.exec(
        "INSERT INTO admission(receiptId,runId,phase,speculative,state,expires) VALUES(?,?,'plan',0,'closed',?)",
        planReceiptId,
        runId,
        Date.now() + 30 * DAY,
      );
      return true;
    });
  }
  dispatch(
    runId: string,
    phase: Phase,
    receiptId: string,
    expectedHeadId: string | null,
    tokenHash: string,
    expectedGeneration: number,
  ) {
    return this.tx(() => {
      if (this.generation() !== expectedGeneration) return false;
      const item = this.slot(receiptId);
      if (!item || item.runId !== runId || item.phase !== phase || item.expires <= Date.now())
        return false;
      if (item.state === "dispatched")
        return item.tokenHash === tokenHash && item.headId === expectedHeadId;
      if (
        item.state !== "granted" ||
        this.blocked ||
        (!item.speculative &&
          (this.holder || this.recovery() || this.active?.receiptId !== receiptId)) ||
        (this.current?.id ?? null) !== expectedHeadId
      )
        return false;
      this.sql.exec(
        "UPDATE admission SET state='dispatched',tokenHash=?,headId=?,expires=? WHERE receiptId=?",
        tokenHash,
        expectedHeadId,
        Date.now() + 125 * 60_000,
        receiptId,
      );
      return true;
    });
  }
  protected liveReceipt(receiptId: string, phase: Phase) {
    const item = this.slot(receiptId);
    return item?.state === "dispatched" && item.phase === phase && item.expires > Date.now()
      ? item
      : null;
  }
  livePhase(runId: string, phase: Phase, receiptId: string) {
    return this.liveReceipt(receiptId, phase)?.runId === runId;
  }
  // Closing revokes backend access immediately. The daemon can still deposit
  // a backup for this receipt while Terraform is stopping.
  canStage(runId: string, receiptId: string) {
    const item = this.slot(receiptId);
    return (
      item?.runId === runId &&
      item.phase === "apply" &&
      (item.state === "dispatched" || item.state === "closing") &&
      item.expires > Date.now()
    );
  }
  executor(runId: string, tokenHash: string) {
    const item = this.sql
      .exec<Slot>(
        "SELECT * FROM admission WHERE runId=? AND tokenHash=? AND state='dispatched' AND expires>?",
        runId,
        tokenHash,
        Date.now(),
      )
      .toArray()[0];
    if (!item) return null;
    const { phase, receiptId, headId } = item;
    return { phase, runId, receiptId, headId };
  }
  close(runId: string, phase: Phase, receiptId: string) {
    this.tx(() => {
      const expires = Date.now() + 30 * DAY;
      this.sql.exec(
        "INSERT OR IGNORE INTO admission(receiptId,runId,phase,speculative,state,expires) VALUES(?,?,?,0,'closed',?)",
        receiptId,
        runId,
        phase,
        expires,
      );
      this.sql.exec(
        `UPDATE admission SET state=CASE WHEN state IN ('dispatched','closing') THEN 'closing' ELSE 'closed' END,
        tokenHash=NULL,expires=CASE WHEN phase='apply' AND state IN ('dispatched','closing') THEN expires ELSE ? END
        WHERE receiptId=? AND phase=? AND runId=?`,
        expires,
        receiptId,
        phase,
        runId,
      );
    });
  }
  release(runId: string, phase: Phase, receiptId: string, uncertain: boolean, stopped = false) {
    this.tx(() => {
      const item = this.slot(receiptId);
      if (!item || item.runId !== runId || item.phase !== phase || item.state === "closed") return;
      if (this.holder?.receiptId === receiptId) this.holder = null;
      for (const [key] of this.kv.list({ prefix: `recovery:${receiptId}:` })) this.kv.delete(key);
      if (
        phase === "apply" &&
        uncertain &&
        (item.state === "dispatched" || item.state === "closing")
      ) {
        this.kv.put("state:generation", this.generation() + 1);
        this.kv.put("state:uncertain", {
          receiptId,
          runId,
          headId: this.current?.id ?? null,
          stopped,
        });
      }
      this.sql.exec(
        "UPDATE admission SET state='closed',tokenHash=NULL,expires=? WHERE receiptId=?",
        Date.now() + 30 * DAY,
        receiptId,
      );
    });
  }
  markStopped(receiptId: string) {
    const current = this.recovery();
    if (current?.receiptId !== receiptId) return false;
    this.kv.put("state:uncertain", { ...current, stopped: true });
    return true;
  }
  protected resolveRecovery() {
    // A concurrent explicit retry might have started preparing a new run
    // against the incident's generation before the operator resolved it.
    this.kv.put("state:generation", this.generation() + 1);
    this.kv.delete("state:uncertain");
  }
  private mayResolve(recovery: Recovery, receiptId: string, expectedHeadId: string | null) {
    return (
      recovery.receiptId === receiptId &&
      recovery.stopped &&
      recovery.headId === expectedHeadId &&
      (this.current?.id ?? null) === expectedHeadId &&
      !this.blocked &&
      !this.holder
    );
  }
  reconcile(receiptId: string, expectedHeadId: string | null) {
    return this.tx(() => {
      const recovery = this.recovery();
      if (!recovery || !this.mayResolve(recovery, receiptId, expectedHeadId)) return false;
      this.resolveRecovery();
      return true;
    });
  }
  acknowledge(receiptId: string, expectedHeadId: string | null, retryId: string) {
    return this.tx(() => {
      if (!retryId) return false;
      const recovery = this.recovery();
      const generation = this.generation();
      if (!recovery) {
        const prior = this.kv.get<Retry>("state:last-retry");
        return (
          prior?.receiptId === receiptId &&
          prior.retryId === retryId &&
          prior.headId === expectedHeadId &&
          prior.generation === generation
        );
      }
      if (!this.mayResolve(recovery, receiptId, expectedHeadId)) return false;
      this.kv.put("state:last-retry", { receiptId, headId: expectedHeadId, retryId, generation });
      return this.kv.delete("state:uncertain");
    });
  }
}

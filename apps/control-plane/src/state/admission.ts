import { grantDeadline } from "@terroir-infra/domain";
import { activeUpgrade, gate, maintenanceEnabled } from "./gate";
import { Records } from "../records";
import type { Env, Principal, Row } from "../platform";
import type { StateHead } from "./snapshot";

export type Phase = "plan" | "apply";
type BootstrapScope = {
  workspaceId: string;
  upgradeId?: string;
  configurationId: string;
  digest?: string;
  ownerId: string;
};
type AdmissionDecision =
  | { state: "waiting" }
  | { state: "closed" }
  | { state: "granted"; grantedAt: number };
type DispatchDecision =
  | { state: "deferred" }
  | { state: "rejected" }
  | { state: "dispatched"; boundAt: number };
type Slot = {
  position: number;
  runId: string;
  phase: Phase;
  receiptId: string;
  speculative: number;
  tokenHash: string | null;
  expires: number;
  headId: string | null;
  transferredFrom: string | null;
  decisionDeadline: number | null;
} & (
  | {
      state: "reserved" | "expired";
      grantedAt: null;
      transferredFrom: string;
      decisionDeadline: number;
    }
  | { state: "waiting" | "closed"; grantedAt: number | null }
  | { state: "granted"; grantedAt: number }
  | { state: "dispatched" | "closing"; grantedAt: number; boundAt: number }
);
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
// Generous limits that keep one workspace from using all runners. Plans over
// the first limit wait. New runs over the second are refused.
const PARALLEL_PLANS = 25;
const UNFINISHED_RUNS = 200;
// One hour to plan, and time for a graceful and then a forced stop.
const PLAN_LIFETIME = 70 * 60_000;
// Leave time for a decision committed just before expiry to reach the queue.
const DECISION_GRACE = 300_000;
// Receipts are created by RunDO before either phase can start. Keep
// tombstones longer than the latest admissible first delivery, including
// clock skew. Eviction of a terminal row can therefore never reopen it.
const FIRST_DELIVERY = 65 * DAY;
const TOMBSTONE = 66 * DAY;
function issuedAt(id: string) {
  return Number(/^receipt-[1-9A-HJ-NP-Za-km-z]{16}-(\d{13})$/.exec(id)?.[1] ?? 0);
}
function freshReceipt(id: string) {
  const issued = issuedAt(id);
  const age = Date.now() - issued;
  return issued > 0 && age >= -300_000 && age < FIRST_DELIVERY;
}
const HOLDER = "state:holder";
export function sameActor(a: Principal, b: Principal) {
  return a.id === b.id && a.kind === b.kind && a.tokenId === b.tokenId;
}

// Waiting calls poll the same row. Expiration revokes executor privileges.
// It cannot establish that a dispatched plan or apply has stopped.
export class Admission extends Records {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS admission(
      position INTEGER PRIMARY KEY,
      receiptId TEXT NOT NULL UNIQUE,
      runId TEXT NOT NULL,
      phase TEXT NOT NULL,
      speculative INTEGER NOT NULL,
      state TEXT NOT NULL,
      tokenHash TEXT,
      grantedAt INTEGER,
      boundAt INTEGER,
      expires INTEGER NOT NULL,
      headId TEXT,
      transferredFrom TEXT,
      decisionDeadline INTEGER,
      CHECK((transferredFrom IS NULL) = (decisionDeadline IS NULL)),
      CHECK(state NOT IN ('reserved','expired') OR (transferredFrom IS NOT NULL AND grantedAt IS NULL)),
      CHECK(state NOT IN ('granted','dispatched','closing') OR grantedAt IS NOT NULL),
      CHECK(state NOT IN ('dispatched','closing') OR boundAt IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS admission_expiry ON admission(expires);
    CREATE INDEX IF NOT EXISTS admission_run ON admission(runId);
    CREATE INDEX IF NOT EXISTS admission_executing ON admission(position) WHERE state IN ('dispatched','closing');
    CREATE INDEX IF NOT EXISTS admission_queue ON admission(position) WHERE state IN ('waiting','reserved','granted','dispatched');
    CREATE INDEX IF NOT EXISTS admission_live ON admission(position) WHERE state NOT IN ('closed','expired') AND speculative=0;`);
    // Transfer is the sole identity change: replace a dispatched plan
    // with a reserved apply at the same position and tombstone the plan.
    this.sql.exec(`CREATE TRIGGER IF NOT EXISTS admission_initial BEFORE INSERT ON admission
      WHEN NEW.state NOT IN ('waiting','closed') OR NEW.phase NOT IN ('plan','apply')
        OR (NEW.speculative != 0 AND NEW.phase != 'plan')
      BEGIN SELECT RAISE(ABORT, 'Invalid initial admission'); END;
    CREATE TRIGGER IF NOT EXISTS admission_step BEFORE UPDATE ON admission
      WHEN NOT (
        OLD.runId = NEW.runId AND OLD.speculative = NEW.speculative AND (
          (OLD.receiptId = NEW.receiptId AND OLD.phase = NEW.phase AND
            OLD.transferredFrom IS NEW.transferredFrom AND OLD.decisionDeadline IS NEW.decisionDeadline AND
            (OLD.grantedAt IS NULL OR OLD.grantedAt IS NEW.grantedAt) AND
            (OLD.boundAt IS NULL OR OLD.boundAt IS NEW.boundAt) AND (
            (OLD.state = NEW.state AND (OLD.state != 'reserved' OR OLD.expires = NEW.expires)) OR
            (OLD.state = 'reserved' AND NEW.state IN ('waiting','granted','expired','closed')) OR
            (OLD.state = 'expired' AND NEW.state = 'closed') OR
            (OLD.state = 'waiting' AND NEW.state IN ('granted','closed')) OR
            (OLD.state = 'granted' AND NEW.state IN ('waiting','dispatched','closed')) OR
            (OLD.state = 'dispatched' AND NEW.state IN ('closing','closed')) OR
            (OLD.state = 'closing' AND NEW.state = 'closed')
          )) OR (
            OLD.receiptId != NEW.receiptId AND OLD.receiptId IS NEW.transferredFrom AND
            OLD.speculative = 0 AND OLD.phase = 'plan' AND NEW.phase = 'apply' AND
            OLD.state = 'dispatched' AND NEW.state = 'reserved'
          )
        )
      ) BEGIN SELECT RAISE(ABORT, 'Invalid admission transition'); END;`);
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
  // The short gate lookup and local transaction must serialize with the
  // deployment scan. If admission sees the gate open, a later inspection
  // waits for its durable decision. Existing checkpoint writes skip this.
  protected guardAdmission<T>(decide: (draining: boolean) => T) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const draining = await maintenanceEnabled(this.env).catch(() => true);
      return decide(draining);
    });
  }
  // Evaluate the same exception under both barriers. An upgraded run that
  // loses its pin must never become an ordinary run after maintenance ends.
  private guardExecution<T>(
    runId: string,
    scope: BootstrapScope | undefined,
    decide: (policy: "open" | "paused" | "reject") => T,
  ) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const state = await gate(this.env)
        .then((row) => ({ enabled: row.enabled, upgrade: scope && activeUpgrade(this.env, row) }))
        .catch(() => null);
      if (!state) return decide("paused");
      if (scope) {
        const { upgrade } = state;
        if (scope.upgradeId || upgrade) {
          const permitted =
            upgrade &&
            upgrade.phase === "configuring" &&
            upgrade.id === scope.upgradeId &&
            upgrade.workspaceId === scope.workspaceId &&
            upgrade.ownerId === scope.ownerId &&
            upgrade.runId === runId &&
            upgrade.configurationId === scope.configurationId &&
            upgrade.configDigest === scope.digest;
          return decide(permitted ? "open" : "reject");
        }
      }
      return decide(state.enabled ? "paused" : "open");
    });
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
    // An expired reservation yields the writer but still owes the run its
    // original decision deadline. Only the run can settle it for collection.
    this.sql.exec(
      `UPDATE admission SET state=CASE WHEN state='reserved' THEN 'expired' ELSE 'closed' END,tokenHash=NULL,expires=?
      WHERE expires<=? AND state IN ('waiting','reserved','granted')`,
      now + TOMBSTONE,
      now,
    );
  }
  protected get active() {
    this.sweep();
    return this.sql
      .exec<Slot>(
        "SELECT * FROM admission WHERE state NOT IN ('closed','expired') AND speculative=0 ORDER BY position LIMIT 1",
      )
      .toArray()[0];
  }
  // A transferred plan owns the writer through approval, including a
  // subsequent deployment pause. Ordinary waiters do not block recovery.
  protected get writer() {
    const first = this.active;
    return first?.state === "waiting" && !first.transferredFrom ? undefined : first;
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
  // An apply counts until its runner has stopped, also when it is being canceled
  // or when its slot was released without proof that Terraform ended.
  applying() {
    if (this.recovery()?.stopped === false) return true;
    return !!this.sql
      .exec(
        "SELECT 1 FROM admission WHERE phase='apply' AND state IN ('dispatched','closing') LIMIT 1",
      )
      .toArray().length;
  }
  // Count plans and ordinary runs apart, so that a caller who may only plan
  // cannot keep others from queueing a change. A run that already has a slot
  // is a repeated request and must reach the original.
  refusesRun(runId: string, speculative: boolean) {
    this.sweep();
    const { runs } = this.sql
      .exec<{ runs: number }>(
        `SELECT COUNT(*) AS runs FROM admission INDEXED BY admission_queue
         WHERE state IN ('waiting','reserved','granted','dispatched') AND speculative=?`,
        +speculative,
      )
      .toArray()[0];
    return (
      runs >= UNFINISHED_RUNS &&
      !this.sql.exec("SELECT 1 FROM admission WHERE runId=? LIMIT 1", runId).toArray().length
    );
  }
  // Serve plans in order. A plan keeps its place once granted, even if dispatch
  // returns it to waiting, because its start deadline is already running.
  private planSlotFree(item: Slot) {
    if (item.grantedAt !== null) return true;
    const now = Date.now();
    const { plans } = this.sql
      .exec<{ plans: number }>(
        `SELECT COUNT(*) AS plans FROM admission INDEXED BY admission_queue
         WHERE state IN ('waiting','reserved','granted','dispatched') AND speculative=1
         AND expires>? AND (grantedAt IS NOT NULL OR position<?)`,
        now,
        item.position,
      )
      .toArray()[0];
    // A canceled plan uses its runner until the stop is confirmed. Closing
    // extends its expiry, so bound this by the longest time a plan can run.
    const { stopping } = this.sql
      .exec<{ stopping: number }>(
        `SELECT COUNT(*) AS stopping FROM admission INDEXED BY admission_executing
         WHERE state IN ('dispatched','closing') AND state='closing' AND speculative=1 AND boundAt>?`,
        now - PLAN_LIFETIME,
      )
      .toArray()[0];
    return plans + stopping < PARALLEL_PLANS;
  }
  // Include speculative plans. Bound the walk at the first read so concurrent
  // arrivals cannot keep a poll open. Observation must not renew a lease.
  queuePage(cursor?: { after: number; through: number }) {
    const limit = 100;
    const slots = this.sql
      .exec<{ position: number; runId: string; receiptId: string }>(
        `SELECT position,runId,receiptId FROM admission INDEXED BY admission_queue
         WHERE state IN ('waiting','reserved','granted','dispatched') AND (expires>? OR state='dispatched')
         AND position>? AND position<=? ORDER BY position LIMIT ?`,
        Date.now(),
        cursor?.after ?? 0,
        cursor?.through ?? Number.MAX_SAFE_INTEGER,
        limit,
      )
      .toArray();
    if (slots.length < limit) return { slots, next: null };
    const through =
      cursor?.through ??
      this.sql.exec<{ last: number }>("SELECT max(position) AS last FROM admission").one().last;
    const after = slots[slots.length - 1].position;
    return { slots, next: after < through ? { after, through } : null };
  }
  stateInfo() {
    const lock = this.holder;
    const running = this.writer;
    const runner: Principal | null = running
      ? { kind: "executor", id: running.runId, name: "Terraform", owner: false }
      : null;
    return {
      head: this.current,
      locked: !!(lock || running || this.blocked || this.recovery()),
      holder: lock?.holder ?? runner,
      // Only manual locks may be released from the console. Read the ID
      // together with the holder and reason so they describe the same lock.
      manualLockId: lock && !lock.receiptId && !lock.expires ? lock.generation : null,
      reason:
        lock?.reason ??
        (this.recovery()
          ? "Apply outcome uncertain"
          : running?.state === "reserved"
            ? "Plan awaiting approval"
            : running
              ? "Run in progress"
              : null),
      markerPending: !!this.kv.get("state:publishing"),
    };
  }
  beginDelete(safe: boolean, token: string) {
    return this.tx(() => {
      if (this.kv.get("state:deletion") === token) return null;
      if (this.holder) return "Workspace is locked.";
      if (
        this.busy() ||
        this.sql
          .exec("SELECT 1 FROM admission WHERE state NOT IN ('closed','expired') LIMIT 1")
          .toArray().length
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
    bootstrap?: BootstrapScope,
  ): Promise<AdmissionDecision> {
    return this.guardExecution(runId, bootstrap, (policy) =>
      this.tx<AdmissionDecision>(() => {
        if (
          policy === "reject" ||
          this.kv.get("state:deletion") ||
          (speculative && phase !== "plan")
        )
          return { state: "closed" };
        // A late ordinary bootstrap request cannot claim the first writer
        // position between the drain scan and the pinned upgrade run.
        if (bootstrap && policy === "paused") return { state: "waiting" };
        this.sweep();
        if (!freshReceipt(receiptId) && !this.slot(receiptId)) return { state: "closed" };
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
          item.state === "expired" ||
          item.state === "closed" ||
          item.state === "closing"
        )
          return { state: "closed" };
        if (item.state === "dispatched") return { state: "granted", grantedAt: item.grantedAt };
        const granted =
          policy === "open" &&
          !this.blocked &&
          (speculative
            ? this.planSlotFree(item)
            : !this.holder && !this.recovery() && this.active?.receiptId === receiptId);
        // A queued waiter can renew its slot. Once eligible, even a lost reply
        // or a return to waiting cannot extend this receipt's start deadline.
        const now = Date.now();
        const grantedAt = item.grantedAt ?? (granted ? now : null);
        this.sql.exec(
          "UPDATE admission SET state=?,grantedAt=?,expires=? WHERE receiptId=?",
          granted ? "granted" : "waiting",
          grantedAt,
          grantedAt === null ? Math.max(item.expires, now + DAY) : grantDeadline(grantedAt),
          receiptId,
        );
        return granted && grantedAt !== null
          ? { state: "granted", grantedAt }
          : { state: "waiting" };
      }),
    );
  }
  transfer(runId: string, planReceiptId: string, applyReceiptId: string, approvalDays = 7) {
    return this.tx(() => {
      const prior = this.slot(applyReceiptId);
      if (prior) {
        // A swept reservation still proves the transfer committed. Replaying
        // its decision deadline lets the run discard it without reopening it.
        return prior.runId === runId &&
          prior.phase === "apply" &&
          prior.transferredFrom === planReceiptId &&
          (prior.state === "reserved" || prior.state === "expired")
          ? { decisionDeadline: prior.decisionDeadline }
          : null;
      }
      if (!freshReceipt(applyReceiptId)) return null;
      const plan = this.liveReceipt(planReceiptId, "plan");
      if (plan?.runId !== runId || plan.speculative || this.active?.receiptId !== planReceiptId)
        return null;
      // Start the decision window exactly once, even on a lost reply. The
      // apply's first grant clock starts only after confirmation.
      const decisionDeadline = Date.now() + approvalDays * DAY;
      this.sql.exec(
        `UPDATE admission SET transferredFrom=receiptId,receiptId=?,phase='apply',state='reserved',
          grantedAt=NULL,boundAt=NULL,tokenHash=NULL,headId=NULL,decisionDeadline=?,expires=? WHERE receiptId=?`,
        applyReceiptId,
        decisionDeadline,
        decisionDeadline + DECISION_GRACE,
        planReceiptId,
      );
      this.sql.exec(
        "INSERT INTO admission(receiptId,runId,phase,speculative,state,expires) VALUES(?,?,'plan',0,'closed',?)",
        planReceiptId,
        runId,
        Date.now() + TOMBSTONE,
      );
      return { decisionDeadline };
    });
  }
  dispatch(
    runId: string,
    phase: Phase,
    receiptId: string,
    expectedHeadId: string | null,
    tokenHash: string,
    expectedGeneration: number,
    timeoutMinutes = 120,
    sensitiveInputs = false,
    bootstrap?: BootstrapScope,
    appliedSecrets?: string,
  ): Promise<DispatchDecision> {
    return this.guardExecution(runId, bootstrap, (policy) =>
      this.tx<DispatchDecision>(() => {
        if (policy === "reject" || this.generation() !== expectedGeneration)
          return { state: "rejected" };
        const item = this.slot(receiptId);
        if (!item || item.runId !== runId || item.phase !== phase || item.expires <= Date.now())
          return { state: "rejected" };
        if (item.state === "dispatched")
          return item.tokenHash === tokenHash && item.headId === expectedHeadId
            ? { state: "dispatched", boundAt: item.boundAt }
            : { state: "rejected" };
        if (item.state !== "granted" && item.state !== "waiting") return { state: "rejected" };
        const changed = (this.current?.id ?? null) !== expectedHeadId;
        // Speculative plans can sample a new head. An approved apply cannot.
        if (changed && !item.speculative) return { state: "rejected" };
        if (
          policy === "paused" ||
          changed ||
          item.state === "waiting" ||
          this.blocked ||
          (!item.speculative &&
            (this.holder || this.recovery() || this.active?.receiptId !== receiptId))
        ) {
          this.sql.exec("UPDATE admission SET state='waiting' WHERE receiptId=?", receiptId);
          return { state: "deferred" };
        }
        // Terraform can copy a sensitive input into an unmarked computed
        // attribute. A future plan can print it after the input is removed.
        // Record the boundary before the first possible provider mutation.
        if (phase === "apply" && sensitiveInputs) this.kv.put("logs:protected", true);
        if (phase === "apply" && appliedSecrets) this.kv.put("logs:secrets", appliedSecrets);
        const boundAt = Date.now();
        this.sql.exec(
          "UPDATE admission SET state='dispatched',tokenHash=?,headId=?,boundAt=?,expires=? WHERE receiptId=?",
          tokenHash,
          expectedHeadId,
          boundAt,
          boundAt + (timeoutMinutes + 5) * 60_000,
          receiptId,
        );
        return { state: "dispatched", boundAt };
      }),
    );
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
  protected protectedLogs() {
    // State without recorded provenance must keep its logs protected.
    return this.kv.get<boolean>("logs:protected") ?? this.current !== null;
  }
  // Encrypted values of the secrets that earlier applies received.
  appliedSecrets() {
    return this.kv.get<string>("logs:secrets") ?? null;
  }
  executionPolicy(runId: string, phase: Phase, receiptId: string) {
    if (!this.livePhase(runId, phase, receiptId)) return null;
    return { protectedLogs: this.protectedLogs() };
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
      const expires = Math.max(issuedAt(receiptId), Date.now()) + TOMBSTONE;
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
    return this.tx(() => {
      const item = this.slot(receiptId);
      if (!item || item.runId !== runId || item.phase !== phase) return null;
      if (item.state === "closed") {
        // A lost release reply can be followed by stronger termination proof.
        // Return this incident's original checkpoint and never undo that proof.
        const prior = this.recovery();
        if (phase !== "apply" || prior?.receiptId !== receiptId || prior.runId !== runId)
          return null;
        if (stopped && !prior.stopped) this.markStopped(receiptId);
        return this.recovery();
      }
      let recovery: Recovery | null = null;
      if (this.holder?.receiptId === receiptId) this.holder = null;
      for (const [key] of this.kv.list({ prefix: `recovery:${receiptId}:` })) this.kv.delete(key);
      if (
        phase === "apply" &&
        uncertain &&
        (item.state === "dispatched" || item.state === "closing")
      ) {
        this.kv.put("state:generation", this.generation() + 1);
        recovery = {
          receiptId,
          runId,
          headId: this.current?.id ?? null,
          stopped,
        };
        this.kv.put("state:uncertain", recovery);
      }
      this.sql.exec(
        "UPDATE admission SET state='closed',tokenHash=NULL,expires=? WHERE receiptId=?",
        Date.now() + TOMBSTONE,
        receiptId,
      );
      return recovery;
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

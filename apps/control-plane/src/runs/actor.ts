import {
  dispatchDeadline,
  needsApply,
  nextDispatch,
  type DispatchEvent,
} from "@terroir-infra/domain";
import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { startupDeadline, type Phase, type PhaseResult } from "@terroir-infra/runner-port";
import { deleteObject, openSecret } from "../artifacts";
import { onRunComplete } from "../automation";
import { audit } from "../events";
import { issueManagement, revokeManagement } from "../identity";
import type { Admission } from "../identity/credentials";
import { planArtifacts, publishedPlan, runner } from "../runner";
import { resolveVariables } from "../variables";
import { rememberSecrets } from "./secrets";
import { workspace, run, type Env, type Principal } from "../platform";
import { moveReason } from "../directory/moves";
import { checkPins } from "./dispatch";
import { LogStore } from "./log";
import { LogSockets } from "./log-socket";
import {
  acceptsCaller,
  automationApprovalCurrent,
  coversConfiguration,
  indexReference,
  movedAway,
  sha256,
  surrenderAutomaticApproval,
  terminal,
  transition,
  tryTransition,
  waiting,
  type Receipt,
  type RunRecord,
} from "./model";

const day = 86_400_000;
const system: Principal = {
  id: "system-move",
  name: "Terroir",
  kind: "organization",
  owner: false,
};

function bootstrapScope(r: RunRecord) {
  if (!r.bootstrap) return undefined;
  return {
    workspaceId: r.workspaceId,
    ownerId: r.creator.id,
    upgradeId: r.upgradeId,
    configurationId: r.config.id,
    digest: r.config.digest,
  };
}

function deadline(receipt: Receipt) {
  return dispatchDeadline(receipt.dispatch, receipt.timeoutMinutes);
}

function preparing({ dispatch }: Receipt) {
  return dispatch.stage === "preparing" || dispatch.stage === "bound";
}

function advanceDispatch(receipt: Receipt, event: DispatchEvent, at = Date.now()) {
  const next = nextDispatch(receipt.dispatch, event, at, receipt.timeoutMinutes);
  if (!next) return false;
  receipt.dispatch = next;
  return true;
}

// A person may approve or cancel a run started by GitHub. Preserve the
// actual decision actor and identify the originating workflow separately.
function workflowSource(r: RunRecord, eventTime?: string) {
  const { admission } = r.creator as Principal & { admission?: Admission };
  if (r.creator.kind !== "ci" || !admission) return;
  const at = eventTime ?? r.timestamps[r.status.replaceAll("_", "-") + "-at"];
  return {
    repository: admission.claims.repository,
    ref: admission.claims.ref,
    run_id: admission.claims.run_id,
    run_attempt: admission.claims.run_attempt,
    rule: admission.rule,
    ruleRevision: admission.revision,
    latencyMs: at && Math.max(0, Date.parse(at) - Date.parse(r.createdAt)),
  };
}

interface Retry {
  next: RunRecord;
  receiptId: string;
  reason: string;
  headId: string | null;
}
type Job = { runId: string; phase: Phase; receiptId: string };

export class RunWorkflow extends WorkflowEntrypoint<Env, Job> {
  async run(event: WorkflowEvent<Job>, step: WorkflowStep) {
    // Workflow history contains only a reference. Materialize credentials at the
    // last possible moment and never return a phase spec or result to Workflows.
    const job = event.payload;
    await step.do(
      job.phase,
      { retries: { limit: 0, delay: "1 second" }, timeout: "125 minutes" },
      async () => {
        await run(this.env, job.runId).execute(job);
      },
    );
  }
}

export class RunDO extends DurableObject<Env> {
  private logs = new LogStore(this.ctx.storage.sql, this.env);
  private sockets = new LogSockets(this.ctx, this.env, () => this.snapshot(), this.logs);
  private advancing = false;

  override fetch(request: Request) {
    return this.sockets.accept(request);
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    return this.sockets.message(socket, message);
  }
  webSocketClose(socket: WebSocket, code: number) {
    if (code !== 1006) socket.close();
  }

  snapshot(): RunRecord | null {
    return this.ctx.storage.kv.get<RunRecord>("run") ?? null;
  }
  private current() {
    const r = this.snapshot();
    if (!r) throw new Error("Run unavailable");
    return r;
  }
  private save(r: RunRecord) {
    this.ctx.storage.kv.put("run", r);
    if (terminal(r) || r.plan.finishedAt) this.sockets.notify();
  }
  private async wake(ms = 1) {
    await this.ctx.storage.setAlarm(Date.now() + ms);
  }
  async start(record: RunRecord) {
    if (this.snapshot()) return false;
    this.save({ ...record, pendingCreateEvent: true });
    await this.wake(30_000);
    // Establish FIFO order before acknowledging creation. The alarm repeats
    // this idempotent admission if the acknowledgement is lost.
    await workspace(this.env, record.workspaceId).admit(
      record.id,
      "plan",
      record.plan.id,
      record.planOnly || record.savePlan,
      bootstrapScope(record),
    );
    await this.ensureIndex(record);
    await this.wake();
    return true;
  }
  private async ensureIndex(r: RunRecord) {
    const kv = this.ctx.storage.kv;
    const cursor = {
      get position(): number | "done" {
        return kv.get<number | "done">("index-attempt") ?? 0;
      },
      set position(ordinal: number) {
        kv.put("index-attempt", ordinal);
      },
    };
    if (cursor.position === "done") return;
    await indexReference(this.env, r.workspaceId, { collection: "runs", id: r.id, cursor });
    kv.put("index-attempt", "done");
  }
  async confirm(actor: Principal, reason?: string, manageTokens = false) {
    const r = this.current();
    if (
      (manageTokens && (!r.bootstrap || actor.kind !== "user" || !actor.owner)) ||
      !acceptsCaller(r, actor) ||
      !tryTransition(r, {
        type: "approve",
        now: Date.now(),
        commentRequired: this.env.REQUIRE_APPROVAL_COMMENT === "true",
        comment: reason,
      })
    )
      return false;
    r.confirmedBy = actor;
    if (r.bootstrap) r.manageTokens = manageTokens;
    (r.decisions ??= []).push({ actor, action: "confirmed", reason });
    this.save(r);
    await this.wake(30_000);
    if (r.savePlan)
      await workspace(this.env, r.workspaceId).admit(
        r.id,
        "apply",
        r.apply.id,
        false,
        bootstrapScope(r),
      );
    await this.wake();
    return true;
  }
  async cancel(
    kind: "canceled" | "force_canceled" | "discarded",
    actor: Principal,
    reason?: string,
    // The caller has the right to stop this phase only.
    phase?: "plan" | "apply",
  ) {
    const r = this.current();
    if (
      !acceptsCaller(r, actor) ||
      (phase && r.phase !== phase) ||
      r[r.phase].result ||
      !tryTransition(r, { type: "stop", reason: kind, now: Date.now() })
    )
      return false;
    (r.decisions ??= []).push({
      actor,
      reason,
      action: kind === "discarded" ? "discard" : kind === "canceled" ? "cancel" : "force-cancel",
    });
    this.save(r);
    await this.wake();
    return true;
  }
  // Unlike a requested cancellation this also stops a finished plan. A started
  // apply keeps running, because only its own outcome can settle the workspace.
  // A run without a recorded project stops only when the caller saw the move.
  async cancelMoved(actor: Principal, moved = false) {
    const seen = this.snapshot();
    if (!seen || !(seen.projectId === undefined ? moved : await movedAway(this.env, seen))) return;
    const r = this.current();
    if (
      r.status === "applying" ||
      !tryTransition(r, { type: "stop", reason: "canceled", now: Date.now() })
    )
      return;
    (r.decisions ??= []).push({ actor, action: "cancel", reason: moveReason });
    this.save(r);
    await this.wake();
  }
  private async publishDecisions() {
    // A force cancellation can supersede graceful cancellation while the
    // executor drains. Keep both decisions and their distinct actors.
    for (;;) {
      const r = this.current();
      if (r.pendingCreateEvent) {
        await audit(this.env, r.creator, "run.created", r.id, {
          eventId: r.id,
          receiptId: r.plan.id,
          workspaceId: r.workspaceId,
          planOnly: r.planOnly,
        });
        const fresh = this.current();
        delete fresh.pendingCreateEvent;
        this.save(fresh);
        continue;
      }
      if (r.pendingPlanEvent) {
        // Confirmation can race a lost audit reply. Keep the original plan
        // timestamp and deduplicate by run even after the apply is underway.
        await audit(this.env, r.creator, "run.planned", r.id, {
          eventId: r.id,
          receiptId: r.plan.id,
          workspaceId: r.workspaceId,
          ...workflowSource(r, r.plan.finishedAt),
        });
        const fresh = this.current();
        delete fresh.pendingPlanEvent;
        this.save(fresh);
        continue;
      }
      const pending = r.decisions?.find((d) => !d.published);
      if (!pending) return;
      await audit(this.env, pending.actor, "run." + pending.action, r.id, {
        eventId: r.id,
        workspaceId: r.workspaceId,
        receiptId: pending.action === "confirmed" ? r.apply.id : r[r.phase].id,
        reason: pending.reason,
        manageTokens: pending.action === "confirmed" ? r.manageTokens : undefined,
      });
      const fresh = this.current();
      fresh.decisions!.find((d) => d.action === pending.action)!.published = true;
      this.save(fresh);
    }
  }
  async preflightApply(receiptId: string) {
    // Providers may take minutes to initialize. Recheck the saved plan's
    // inputs before Terraform starts, then observe any concurrent stop.
    const prior = this.current();
    if (prior.apply.id !== receiptId || !(await checkPins(this.env, prior, "apply"))) return false;
    const r = this.current();
    if (
      r.phase !== "apply" ||
      r.status !== "applying" ||
      r.stop ||
      Date.now() >= deadline(r.apply) ||
      r.apply.id !== receiptId ||
      r.apply.dispatch.stage !== "sent" ||
      r.apply.result
    )
      return false;
    if (r.bootstrap && !r.apply.managementReady) {
      r.apply.managementReady = true;
      this.save(r);
    }
    return true;
  }
  recordExpiry(receiptId: string, expiresAt: number) {
    const r = this.current(),
      receipt = r[r.phase];
    if (
      !Number.isFinite(expiresAt) ||
      r.stop ||
      terminal(r) ||
      receipt.id !== receiptId ||
      receipt.dispatch.stage !== "sent" ||
      receipt.result
    )
      throw new Error("Phase no longer active");
    receipt.expiresAt = Math.max(receipt.expiresAt ?? 0, expiresAt);
    this.save(r);
  }
  async appendLog(phase: Phase, receiptId: string, chunk: string, seq: number) {
    await this.logs.append(() => this.current(), phase, receiptId, chunk, seq);
    this.sockets.notify(phase);
  }
  readLog(phase: Phase, offset: number, limit: number) {
    const r = this.current();
    if (r.expired) throw new Error("Log expired");
    return this.logs.read(r, phase, offset, limit);
  }
  logEnd(phase: Phase) {
    return this.logs.end(phase);
  }
  private fail(message: string, timedOut = false) {
    const r = this.current();
    if (tryTransition(r, { type: "stop", reason: "errored", now: Date.now() })) {
      if (timedOut) r[r.phase].timedOut = true;
      r.error = message;
      this.save(r);
    }
  }
  private saveResult(job: Job, result: PhaseResult | "interrupted") {
    const r = this.current();
    if (
      r.phase !== job.phase ||
      r[job.phase].id !== job.receiptId ||
      r[job.phase].dispatch.stage !== "sent" ||
      r.stop ||
      terminal(r) ||
      r[job.phase].result
    )
      return;
    if (result === "interrupted") {
      this.fail("The runner did not return a result. Check for changes before retrying.");
      return;
    }
    r[job.phase].result = result;
    this.save(r);
  }
  private activePreparation(job: Job) {
    const r = this.current();
    const receipt = r[job.phase];
    if (
      r.stop ||
      terminal(r) ||
      r.phase !== job.phase ||
      receipt.id !== job.receiptId ||
      !preparing(receipt)
    )
      return null;
    if (Date.now() < deadline(receipt)) return r;
    this.fail("Execution preparation exceeded its deadline.");
    return null;
  }
  execute(job: Job) {
    return this.prepare(job, "prepare");
  }
  private async prepare(job: Job, event: "prepare" | "resume") {
    const { phase, receiptId, runId } = job;
    const r = this.current();
    const receipt = r[phase];
    if (
      r.id !== runId ||
      r.phase !== phase ||
      receipt.id !== receiptId ||
      receipt.dispatch.stage === "queued" ||
      r.stop ||
      terminal(r) ||
      waiting(r)
    )
      return;
    if (!advanceDispatch(receipt, event)) {
      // A replay can inspect the same attempt. Only the alarm may resume
      // after explicit deferral and a fresh workspace grant.
      if (receipt.dispatch.stage === "sent" && !receipt.result) {
        const outcome = await runner(this.env, runId, phase)
          .inspect(receiptId, startupDeadline(receipt.dispatch.startedAt, deadline(receipt)))
          .catch(() => null);
        if (outcome) this.saveResult(job, outcome);
      }
      await this.wake();
      return;
    }
    this.save(r);
    try {
      await this.wake(30_000);
      if (!this.activePreparation(job)) return;
      const pins = await checkPins(this.env, r, phase);
      if (!pins && (await movedAway(this.env, r))) {
        await this.cancelMoved(system);
        return;
      }
      if (!pins) {
        this.fail("The plan is stale or authorization has changed. Queue a fresh plan.");
        return;
      }
      const overrides = r.sealedVariables
        ? (JSON.parse(await openSecret(this.env, r.id, r.sealedVariables)) as {
            key: string;
            value: string;
          }[])
        : [];
      const variables = await resolveVariables(this.env, r.workspaceId, pins.variables, overrides);
      const token =
        "tfc_exec_" +
        r.workspaceId +
        "." +
        runId +
        "." +
        crypto.randomUUID().replaceAll("-", "") +
        crypto.randomUUID().replaceAll("-", "");
      const store = workspace(this.env, r.workspaceId);
      const timeoutMinutes = r[phase].timeoutMinutes;
      // A queued run cannot carry automatic approval across schedule
      // revisions, a change to its trigger destination or a partial apply.
      if (!(await automationApprovalCurrent(this.env, r))) {
        if (phase === "apply") {
          this.fail("Automatic approval changed. Queue a fresh plan for manual approval.");
          return;
        }
        await surrenderAutomaticApproval(this.env, r);
        const queued = this.activePreparation(job);
        if (!queued) return;
        queued.autoApply = false;
        this.save(queued);
      }
      const tokenHash = await sha256(token);
      const sensitive = variables.some((variable) => variable.sensitive);
      // Unreadable former values only cost the text of an error. They must not
      // stop the run, and the runner hides that text without them.
      const secrets = await rememberSecrets(
        this.env,
        r.workspaceId,
        await store.appliedSecrets(),
        variables,
      ).catch(() => null);
      if (!this.activePreparation(job)) return;
      const decision = await store.dispatch(
        runId,
        phase,
        receiptId,
        pins.head?.id ?? null,
        tokenHash,
        pins.generation,
        timeoutMinutes,
        r.bootstrap || sensitive,
        bootstrapScope(r),
        // An apply whose secrets were not recorded must hide later errors.
        secrets ? secrets.applied : sensitive ? "unreadable" : undefined,
      );
      const active = this.activePreparation(job);
      if (!active) return;
      if (decision.state === "deferred") {
        if (!advanceDispatch(active[phase], "defer")) return;
        this.save(active);
        return;
      }
      if (decision.state !== "dispatched") {
        this.fail("Workspace lease or state has changed. Queue a fresh plan.");
        return;
      }
      if (!advanceDispatch(active[phase], "bind", decision.boundAt)) return;
      transition(active, { type: "begin", phase });
      active.pins = pins;
      this.save(active);
      const managementToken = r.bootstrap
        ? await issueManagement(
            this.env,
            r.workspaceId,
            runId,
            phase,
            receiptId,
            timeoutMinutes,
            r.manageTokens === true,
          )
        : undefined;
      const policy = await store.executionPolicy(runId, phase, receiptId);
      const dispatch = this.activePreparation(job);
      if (!dispatch) return;
      if (!policy) {
        this.fail("Workspace lease expired.");
        return;
      }
      const bound = dispatch[phase].dispatch;
      if (bound.stage !== "bound" || !advanceDispatch(dispatch[phase], "send")) return;
      this.save(dispatch);
      const saved = r.plan.result?.savedPlan;
      const result = await runner(this.env, runId, phase).execute({
        boundAt: bound.startedAt,
        protectedLogs: policy.protectedLogs,
        formerSecrets: secrets?.former,
        gatewayRevision: pins.gateway,
        timeoutMinutes,
        runId,
        phase,
        receiptId,
        token,
        managementToken,
        variables,
        workspaceId: r.workspaceId,
        options: r.options,
        terraformVersion: r.terraformVersion,
        workingDirectory: r.workingDirectory,
        configKey: r.config.configKey,
        configDigest: r.config.digest!,
        savedPlan: phase === "apply" && saved ? publishedPlan(r, saved) : undefined,
      });
      // A null result means the runner accepted the job. Reconcile the
      // receipt by alarm, without holding the Workflow RPC open for hours.
      if (result) this.saveResult(job, result);
    } catch {
      // A lost RPC can leave Terraform running. The alarm inspects this exact
      // receipt until it has a result or the execution deadline expires.
      if (this.activePreparation(job)) this.fail("The runner could not start.");
    } finally {
      await this.wake(this.current()[phase].dispatch.stage === "deferred" ? 5_000 : 1);
    }
  }

  // All cross-actor writes below are replayable. Keep the alarm armed until the
  // durable receipt, queue release and completion notification agree.
  async alarm() {
    await this.wake(30_000);
    await this.advance();
  }
  async reconcile() {
    const r = this.snapshot();
    if (r && (!terminal(r) || !r.published) && !(await this.ctx.storage.getAlarm()))
      await this.wake();
  }
  private async advance() {
    if (this.advancing) return;
    this.advancing = true;
    try {
      await this.ensureIndex(this.current());
      let r = this.current();
      if (terminal(r)) {
        await this.resumeRetry();
        await this.publishDecisions();
        await this.publish(this.current());
        return;
      }
      if (r.stop) {
        await this.finishStopped(r);
        return;
      }
      // A failing notification must not keep an expired plan in the queue.
      const due = waiting(r) && Date.now() >= (r.decisionDeadline ?? 0);
      if (
        !due &&
        (r.pendingCreateEvent || r.pendingPlanEvent || r.decisions?.some((d) => !d.published))
      ) {
        // A missing entry for the start does not hold up the run. Everything
        // after it is published only once that entry exists.
        const early = !r.pendingPlanEvent && !r.decisions?.length;
        await this.publishDecisions().catch((e) => {
          if (!early) throw e;
          console.warn("Run start not published yet", (e as Error).name);
        });
        r = this.current();
        if (r.stop) {
          await this.finishStopped(r);
          return;
        }
      }
      if (waiting(r)) {
        if (Date.now() < (r.decisionDeadline ?? 0)) {
          // Saved plans hold no place in the queue, so a move cannot find them.
          if (await movedAway(this.env, r)) {
            await this.cancelMoved(system);
            return;
          }
          await this.wake(Math.min(3600_000, r.decisionDeadline! - Date.now()));
          if (!waiting(this.current()) || this.current().stop) await this.wake();
          return;
        }
        transition(r, { type: "expire", now: Date.now() });
        this.save(r);
        await this.finishStopped(r);
        return;
      }
      const phase = r.phase;
      const receipt = r[phase];
      if (receipt.result) {
        if (receipt.result.exitCode !== 0) {
          this.fail(
            receipt.result.started
              ? "Terraform " + phase + " failed. Check the phase log."
              : receipt.result.error === "Runner failed during init"
                ? "Terraform initialization failed. Check the phase log."
                : "Runner startup or authorization failed. Queue a fresh plan.",
          );
          await this.finishStopped(this.current());
        } else await this.complete(r);
        return;
      }
      if (receipt.dispatch.stage === "sent") {
        const started = receipt.dispatch.startedAt;
        const result = await runner(this.env, r.id, phase)
          .inspect(receipt.id, startupDeadline(started, deadline(receipt)))
          .catch(() => null);
        if (result) this.saveResult({ runId: r.id, phase, receiptId: receipt.id }, result);
        const latest = this.current();
        if (latest.stop || latest[phase].result) {
          await this.wake();
          return;
        }
        const remaining = deadline(receipt) - Date.now();
        if (remaining <= 0) {
          this.fail("Execution deadline exceeded.", true);
          await this.finishStopped(this.current());
        } else {
          const elapsed = Date.now() - started;
          const interval = elapsed < 10_000 ? 750 : elapsed < 60_000 ? 3_000 : 10_000;
          await this.wake(Math.min(interval, remaining));
        }
        return;
      }
      if (preparing(receipt)) {
        // An interrupted preparation might have bound the workspace slot,
        // but the runner RPC cannot leave before the durable sent marker.
        if (Date.now() >= deadline(receipt)) {
          this.fail("Execution preparation exceeded its deadline.");
          await this.finishStopped(this.current());
        }
        return;
      }
      if (Date.now() >= deadline(receipt)) {
        this.fail("The phase could not start within two hours. Queue a fresh plan.");
        await this.finishStopped(this.current());
        return;
      }
      const store = workspace(this.env, r.workspaceId);
      if (!r.planOnly && (await store.generation()) !== r.admissionGeneration) {
        this.fail("The workspace requires a fresh plan following an uncertain apply.");
        await this.wake();
        return;
      }
      const grant = await store.admit(
        r.id,
        phase,
        receipt.id,
        phase === "plan" && (r.planOnly || r.savePlan),
        bootstrapScope(r),
      );
      if (grant.state === "closed") {
        this.fail("Queue admission expired.");
        await this.wake();
        return;
      }
      if (grant.state === "waiting") {
        await this.wake(5_000);
        return;
      }
      const granted = this.current();
      if (granted.stop || granted.phase !== phase || terminal(granted)) {
        await this.wake();
        return;
      }
      const current = granted[phase];
      const params = { runId: r.id, phase, receiptId: receipt.id };
      if (current.dispatch.stage === "deferred") {
        // The Workflow already completed. Claim the same receipt before
        // yielding and leave the alarm free to enforce deadlines and stops.
        this.ctx.waitUntil(this.prepare(params, "resume"));
        return;
      }
      if (current.dispatch.stage === "queued" && advanceDispatch(current, "grant", grant.grantedAt))
        this.save(granted);
      if (current.dispatch.stage !== "granted" || Date.now() >= deadline(current)) return;
      try {
        await this.env.RUN_WORKFLOW.create({ id: receipt.id, params });
      } catch {
        // Creation may have committed before acknowledgement.
        const instance = await this.env.RUN_WORKFLOW.get(receipt.id);
        const status = await instance.status();
        const latest = this.current()[phase];
        if (
          ["errored", "terminated", "complete"].includes(status.status) &&
          latest.dispatch.stage === "granted"
        ) {
          this.fail("Unable to start execution.");
          await this.wake();
        }
      }
    } finally {
      this.advancing = false;
    }
  }
  private async complete(r: RunRecord) {
    const phase = r.phase,
      receipt = r[phase];
    const store = workspace(this.env, r.workspaceId);
    const applyNext =
      phase === "plan" && needsApply(r, r.plan.result!.hasChanges, !!r.options.allowEmptyApply);
    if (applyNext && !r.plan.result!.savedPlan) {
      this.fail("Runner did not return a saved plan.");
      await this.wake();
      return;
    }
    if (r.bootstrap) await revokeManagement(this.env, receipt.id);
    let decisionDeadline: number | undefined;
    if (applyNext && !r.savePlan) {
      const reservation = await store.transfer(r.id, r.plan.id, r.apply.id, r.approvalDays);
      if (!reservation) {
        this.fail("Plan lease expired.");
        await this.wake();
        return;
      }
      decisionDeadline = reservation.decisionDeadline;
    } else {
      if (phase === "apply" && r.stateChanged === undefined) {
        const head = await store.head();
        // Commit configuration before releasing the writer. A later speculative
        // upload or saved plan cannot silently change the drift baseline.
        await store.recordConfiguration({
          type: "applied",
          id: r.config.id,
          ordinal: r.config.ordinal,
          runId: r.id,
          receiptId: receipt.id,
          complete: coversConfiguration(r),
        });
        // Persist this checkpoint before release. Completion replay must never
        // replace the configuration of a newer writer.
        const saved = this.current();
        saved.stateChanged =
          !!head && head.receiptId === receipt.id && head.id !== r.pins?.head?.id;
        this.save(saved);
      }
      await store.release(r.id, phase, receipt.id, false);
    }
    // Recheck after the plan and lease transfer, before automatic confirmation.
    const approvalCurrent = phase !== "plan" || (await automationApprovalCurrent(this.env, r));
    if (!approvalCurrent) await surrenderAutomaticApproval(this.env, r);
    const fresh = this.current();
    if (fresh.stop) {
      await this.wake();
      return;
    }
    const now = Date.now();
    const expired = decisionDeadline !== undefined && now >= decisionDeadline;
    if (!approvalCurrent || expired) fresh.autoApply = false;
    fresh[phase].finishedAt = new Date(now).toISOString();
    if (phase === "plan") {
      transition(fresh, {
        type: "plan-completed",
        hasChanges: fresh.plan.result!.hasChanges,
        allowEmptyApply: !!fresh.options.allowEmptyApply,
        deadline: decisionDeadline ?? now + fresh.approvalDays * day,
      });
      if (fresh.status === "confirmed") fresh.confirmedBy = fresh.creator;
      if (expired) transition(fresh, { type: "expire", now });
      else if (waiting(fresh)) fresh.pendingPlanEvent = true;
    } else transition(fresh, { type: "applied" });
    this.save(fresh);
    await this.wake();
  }
  private async finishStopped(r: RunRecord) {
    const store = workspace(this.env, r.workspaceId);
    const phase = r.phase,
      receipt = r[phase];
    // Close both slots, including a transfer racing with plan cancellation.
    await store.close(r.id, "plan", r.plan.id);
    await store.close(r.id, "apply", r.apply.id);
    if (r.bootstrap) await revokeManagement(this.env, receipt.id);
    // A replay after a lost release reply need not stop the same runner again.
    const requested = receipt.dispatch.stage === "sent";
    const pending = phase === "apply" && requested ? await store.recovery() : null;
    const verified = pending?.receiptId === receipt.id && pending.stopped;
    let stopped = true;
    if (requested && !receipt.result && !verified) {
      // Keep the staging permit alive during a bounded interrupt on timeout.
      const hardDeadline = deadline(receipt) + 60_000;
      const force =
        (this.current().stop !== "canceled" && !receipt.timedOut) || Date.now() >= hardDeadline;
      stopped = await runner(this.env, r.id, phase)
        .cancel(receipt.id, force)
        .catch(() => false);
      if (!stopped && !force) {
        if (this.current().stop !== "force_canceled" && Date.now() < hardDeadline) {
          await this.wake(5_000);
          return;
        }
        // A forced stop can arrive while the original SIGINT is in flight.
        // Attempt termination before releasing into an uncertain outcome.
        stopped = await runner(this.env, r.id, phase)
          .cancel(receipt.id, true)
          .catch(() => false);
      }
    }
    // A plan has no apply recovery record. Keep the closing slot visible
    // to maintenance until the runner confirms it has stopped.
    if (phase === "plan" && !stopped) {
      await this.wake(5_000);
      return;
    }
    const uncertain = phase === "apply" && requested && (!receipt.result || receipt.result.started);
    await store.release(r.id, "plan", r.plan.id, false);
    const recovery = await store.release(r.id, "apply", r.apply.id, uncertain, stopped);
    const fresh = this.current();
    transition(fresh, {
      type: "settled",
      recovery: recovery
        ? {
            receiptId: recovery.receiptId,
            headId: recovery.headId,
            stopped: recovery.stopped,
            expiresAt: fresh.apply.expiresAt,
          }
        : undefined,
    });
    this.save(fresh);
    await this.wake();
  }
  async markStopped(receiptId: string) {
    const r = this.current();
    if (tryTransition(r, { type: "verified-stop", receiptId })) this.save(r);
  }
  async approveRetry(next: RunRecord, reason: string, headId: string | null) {
    const r = this.current();
    if (
      !acceptsCaller(r, next.creator) ||
      !r.recovery?.stopped ||
      r.recovery.retryId ||
      this.ctx.storage.kv.get("retry")
    )
      return false;
    // Persist the authorized, fresh manual plan before clearing the workspace
    // fence. Only this actor can claim the decision for the interrupted run.
    const retry: Retry = { next, reason, headId, receiptId: r.recovery.receiptId };
    this.ctx.storage.kv.put("retry", retry);
    await this.wake(30_000);
    // A concurrent alarm may already have completed this same claim.
    return (await this.resumeRetry()) || this.current().recovery?.retryId === next.id;
  }
  private async resumeRetry() {
    const retry = this.ctx.storage.kv.get<Retry>("retry");
    if (!retry) return false;
    const { next, headId, reason, receiptId } = retry;
    const prior = this.current();
    const details = {
      eventId: next.id,
      workspaceId: prior.workspaceId,
      headId,
      receiptId,
      reason,
      retryId: next.id,
    };
    await audit(this.env, next.creator, "run.retry_requested", prior.id, details);
    const store = workspace(this.env, prior.workspaceId);
    if (!(await store.acknowledge(receiptId, headId, next.id))) {
      await audit(this.env, next.creator, "run.retry_rejected", prior.id, details);
      this.ctx.storage.kv.delete("retry");
      return false;
    }
    // Both acknowledgement and enqueue are idempotent for this run ID.
    await run(this.env, next.id).start(next);
    await audit(this.env, next.creator, "run.retry", prior.id, details);
    const old = this.current();
    if (old.recovery?.retryId !== next.id) {
      transition(old, { type: "retried", receiptId, retryId: next.id });
      this.save(old);
    }
    this.ctx.storage.kv.delete("retry");
    return true;
  }
  private async publish(r: RunRecord) {
    if (!r.published) {
      const decision = r.decisions?.at(-1);
      const actor =
        r.stop === "discarded" && !decision
          ? { id: "system-expiry", name: "Terroir", kind: "organization" as const, owner: false }
          : (decision?.actor ?? r.confirmedBy ?? r.creator);
      await audit(this.env, actor, "run." + r.status, r.id, {
        ...workflowSource(r),
        reason: decision?.reason,
        workspaceId: r.workspaceId,
        eventId: r.id,
        receiptId: r[r.phase].id,
        uncertain: !!r.recovery,
        planOnly: r.planOnly,
        drift:
          r.automation === "drift" &&
          r.status === "planned_and_finished" &&
          !!r.plan.result?.hasChanges,
      });
      await onRunComplete(
        this.env,
        r.workspaceId,
        r.id,
        r.status,
        !!r.plan.result?.hasChanges,
        !!r.stateChanged && r.status === "applied",
        r.timestamps["applied-at"],
      );
      r = this.current();
      r.published = true;
      this.save(r);
    }
    if (r.recovery) {
      if (this.ctx.storage.kv.get("retry")) {
        await this.wake();
        return;
      }
      // Recovery evidence remains inspectable even after an operator retries.
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const days = Number(this.env.RUN_RETENTION_DAYS ?? 30);
    const deadline =
      Date.parse(r.timestamps[r.status.replaceAll("_", "-") + "-at"]) +
      day * (days > 0 ? days : 30);
    if (!r.expired && Date.now() < deadline) {
      await this.ctx.storage.setAlarm(deadline);
      return;
    }
    r.expired = true;
    this.save(r);
    if (!(await this.logs.expire(r.id))) {
      await this.wake(1_000);
      return;
    }
    // A failed publication can leave objects without a savedPlan result.
    // Delete only the three keys belonging to this expired plan receipt.
    if (r.plan.dispatch.stage === "sent") {
      for (const key of Object.values(planArtifacts(r.workspaceId, r.id, r.plan.id)))
        await deleteObject(this.env, this.env.ARTIFACTS_BUCKET, key);
    }
    await this.ctx.storage.deleteAlarm();
  }
}

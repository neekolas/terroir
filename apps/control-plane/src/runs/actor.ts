import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Phase, PhaseResult } from "@terroir/runner-port";
import { deleteObject, openSecret } from "../artifacts";
import { onRunComplete } from "../automation";
import { audit } from "../events";
import { issueManagement, revokeManagement } from "../identity";
import { runner } from "../runner";
import { resolveVariables } from "../variables";
import { workspace, run, type Env, type Principal } from "../platform";
import { checkPins } from "./dispatch";
import { LogStore } from "./log";
import {
  indexReference,
  read,
  sha256,
  terminal,
  transition,
  waiting,
  type RunRecord,
} from "./model";

const day = 86_400_000;
const executionLimit = 2 * 60 * 60_000;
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
  private advancing = false;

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
  }
  private async wake(ms = 1) {
    await this.ctx.storage.setAlarm(Date.now() + ms);
  }
  async start(record: RunRecord) {
    if (this.snapshot()) return false;
    this.save(record);
    await this.wake(30_000);
    // Establish FIFO order before acknowledging creation. The alarm repeats
    // this idempotent admission if the acknowledgement is lost.
    await workspace(this.env, record.workspaceId).admit(
      record.id,
      "plan",
      record.plan.id,
      record.planOnly || record.savePlan,
    );
    await this.ensureIndex(record);
    await this.wake();
    return true;
  }
  private async ensureIndex(r: RunRecord) {
    if (this.ctx.storage.kv.get<boolean>("indexed")) return;
    await indexReference(this.env, r.workspaceId, "runs", r.id);
    this.ctx.storage.kv.put("indexed", true);
  }
  async confirm(actor: Principal) {
    const r = this.current();
    if (!waiting(r) || r.stop || Date.now() >= (r.decisionDeadline ?? 0)) return false;
    r.confirmedBy = actor;
    transition(r, "confirmed");
    this.save(r);
    await this.wake(30_000);
    if (r.savePlan) await workspace(this.env, r.workspaceId).admit(r.id, "apply", r.apply.id);
    await this.wake();
    return true;
  }
  async cancel(kind: "canceled" | "force_canceled" | "discarded") {
    const r = this.current();
    if (
      terminal(r) ||
      !!r[r.phase].result ||
      (kind === "discarded" && !waiting(r)) ||
      (r.stop && !(kind === "force_canceled" && r.stop === "canceled"))
    )
      return false;
    r.stop = kind;
    this.save(r);
    await this.wake();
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
      !receipt.dispatched ||
      receipt.result
    )
      throw new Error("Phase no longer active");
    receipt.expiresAt = Math.max(receipt.expiresAt ?? 0, expiresAt);
    this.save(r);
  }
  appendLog(phase: Phase, receiptId: string, chunk: string, seq: number) {
    return this.logs.append(() => this.current(), phase, receiptId, chunk, seq);
  }
  readLog(phase: Phase, offset: number, limit: number) {
    const r = this.current();
    if (r.expired) throw new Error("Log expired");
    return this.logs.read(r, phase, offset, limit);
  }
  private fail(message: string) {
    const r = this.current();
    if (!terminal(r) && !r.stop) {
      r.stop = "errored";
      r.error = message;
      this.save(r);
    }
  }
  private saveResult(job: Job, result: PhaseResult) {
    const r = this.current();
    if (
      r.phase !== job.phase ||
      r[job.phase].id !== job.receiptId ||
      terminal(r) ||
      r[job.phase].result
    )
      return;
    r[job.phase].result = result;
    this.save(r);
  }
  async execute(job: Job) {
    const { phase, receiptId, runId } = job;
    const r = this.current();
    if (
      r.id !== runId ||
      r.phase !== phase ||
      r[phase].id !== receiptId ||
      r.stop ||
      terminal(r) ||
      waiting(r)
    )
      return;
    if (r[phase].started) {
      // A replay can reconcile the original receipt, never repeat dispatch.
      if (r[phase].dispatched && !r[phase].result) {
        const outcome = await runner(this.env, runId, phase).inspect(receiptId);
        if (outcome) this.saveResult(job, outcome);
      }
      await this.wake();
      return;
    }
    r[phase].started = Date.now();
    transition(r, phase === "plan" ? "planning" : "applying");
    this.save(r);
    await this.wake(30_000);
    try {
      const pins = await checkPins(this.env, r, phase);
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
      if (this.current().stop) return;
      if (
        !(await store.dispatch(runId, phase, receiptId, pins.head?.id ?? null, await sha256(token)))
      ) {
        this.fail("Workspace lease or state has changed. Queue a fresh plan.");
        return;
      }
      const active = this.current();
      if (active.stop || terminal(active)) return;
      active.pins = pins;
      active[phase].dispatched = true;
      this.save(active);
      const managementToken = r.bootstrap
        ? await issueManagement(this.env, r.workspaceId, runId, phase, receiptId)
        : undefined;
      if (!(await store.livePhase(runId, phase, receiptId)) || this.current().stop) {
        this.fail("Workspace lease expired.");
        return;
      }
      const result = await runner(this.env, runId, phase).execute({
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
        savedPlan: phase === "apply" ? r.plan.result?.savedPlan : undefined,
      });
      this.saveResult(job, result);
    } catch {
      // Loss of the dispatch response is not permission to run another command.
      const known = this.current()[phase].dispatched
        ? await runner(this.env, runId, phase)
            .inspect(receiptId)
            .catch(() => null)
        : null;
      if (known) this.saveResult(job, known);
      else this.fail("The runner could not confirm the outcome.");
    } finally {
      await this.wake();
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
      const r = this.current();
      if (terminal(r)) {
        await this.publish(r);
        return;
      }
      if (r.stop) {
        await this.finishStopped(r);
        return;
      }
      if (waiting(r)) {
        if (Date.now() < (r.decisionDeadline ?? 0)) {
          await this.wake(Math.min(3600_000, r.decisionDeadline! - Date.now()));
          if (!waiting(this.current()) || this.current().stop) await this.wake();
          return;
        }
        r.stop = "discarded";
        this.save(r);
        await this.finishStopped(r);
        return;
      }
      const phase = r.phase;
      const receipt = r[phase];
      if (receipt.result) {
        if (receipt.result.exitCode !== 0) {
          this.fail("Terraform " + phase + " failed. Check the phase log.");
          await this.finishStopped(this.current());
        } else await this.complete(r);
        return;
      }
      if (receipt.started) {
        const result = receipt.dispatched
          ? await runner(this.env, r.id, phase)
              .inspect(receipt.id)
              .catch(() => null)
          : null;
        if (result) {
          this.saveResult({ runId: r.id, phase, receiptId: receipt.id }, result);
          await this.wake();
          return;
        }
        if (Date.now() - receipt.started >= executionLimit) {
          this.fail("Execution deadline exceeded.");
          await this.finishStopped(this.current());
        }
        return;
      }
      const store = workspace(this.env, r.workspaceId);
      const grant = await store.admit(
        r.id,
        phase,
        receipt.id,
        phase === "plan" && (r.planOnly || r.savePlan),
      );
      if (grant === "closed") {
        this.fail("Queue admission expired.");
        await this.wake();
        return;
      }
      if (grant === "waiting") {
        await this.wake(5_000);
        return;
      }
      if (this.current().stop) {
        await this.wake();
        return;
      }
      const params = { runId: r.id, phase, receiptId: receipt.id };
      try {
        await this.env.RUN_WORKFLOW.create({ id: receipt.id, params });
      } catch {
        // Creation may have committed before acknowledgement.
        const instance = await this.env.RUN_WORKFLOW.get(receipt.id);
        const status = await instance.status();
        if (
          ["errored", "terminated", "complete"].includes(status.status) &&
          !this.current()[phase].started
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
    const needsApply =
      phase === "plan" &&
      !r.planOnly &&
      (r.plan.result!.hasChanges || r.options.allowEmptyApply || r.savePlan);
    if (needsApply && !r.plan.result!.savedPlan) {
      this.fail("Runner did not return a saved plan.");
      await this.wake();
      return;
    }
    if (r.bootstrap) await revokeManagement(this.env, receipt.id);
    if (needsApply && !r.savePlan) {
      if (!(await store.transfer(r.id, r.plan.id, r.apply.id))) {
        this.fail("Plan lease expired.");
        await this.wake();
        return;
      }
    } else {
      if (phase === "apply" && r.stateChanged === undefined) {
        const head = await store.head();
        // Commit configuration before releasing the writer. A later speculative
        // upload or saved plan cannot silently change the drift baseline.
        const prior = await read<string>(store, "committed-configuration");
        if (
          prior.value !== r.config.id &&
          !(await store.compareAndSet("committed-configuration", prior.version, r.config.id))
        )
          throw new Error("Configuration commit conflict");
        // Persist this checkpoint before release. Completion replay must never
        // replace the configuration of a newer writer.
        const saved = this.current();
        saved.stateChanged =
          !!head && head.receiptId === receipt.id && head.id !== r.pins?.head?.id;
        this.save(saved);
      }
      await store.release(r.id, phase, receipt.id, false);
    }
    const fresh = this.current();
    if (fresh.stop) {
      await this.wake();
      return;
    }
    fresh[phase].finishedAt = new Date().toISOString();
    if (needsApply) {
      fresh.phase = "apply";
      fresh.decisionDeadline = Date.now() + 7 * day;
      if (fresh.autoApply) {
        fresh.confirmedBy = fresh.creator;
        transition(fresh, "confirmed");
      } else transition(fresh, fresh.savePlan ? "planned_and_saved" : "planned");
    } else transition(fresh, phase === "plan" ? "planned_and_finished" : "applied");
    this.save(fresh);
    await this.wake();
    if (waiting(fresh))
      await audit(this.env, fresh.creator, "run.planned", fresh.id, {
        workspaceId: fresh.workspaceId,
      });
  }
  private async finishStopped(r: RunRecord) {
    const store = workspace(this.env, r.workspaceId);
    const phase = r.phase,
      receipt = r[phase];
    // Close both slots, including a transfer racing with plan cancellation.
    await store.close(r.id, "plan", r.plan.id);
    await store.close(r.id, "apply", r.apply.id);
    if (r.bootstrap) await revokeManagement(this.env, receipt.id);
    let stopped = true;
    if (receipt.dispatched && !receipt.result) {
      stopped = await runner(this.env, r.id, phase)
        .cancel(receipt.id, r.stop !== "canceled")
        .catch(() => false);
      if (!stopped && r.stop === "canceled" && this.current().stop === "canceled") {
        await this.wake(5_000);
        return;
      }
    }
    const uncertain =
      phase === "apply" &&
      !!receipt.dispatched &&
      (!receipt.result || (receipt.result.started && receipt.result.exitCode !== 0));
    await store.release(r.id, "plan", r.plan.id, false);
    await store.release(r.id, "apply", r.apply.id, uncertain, stopped);
    const head = uncertain ? await store.head() : null;
    const fresh = this.current();
    if (uncertain)
      fresh.recovery = {
        receiptId: receipt.id,
        headId: head?.id ?? null,
        stopped,
        expiresAt: fresh.apply.expiresAt,
      };
    transition(fresh, fresh.stop!);
    this.save(fresh);
    await this.wake();
  }
  async markStopped(receiptId: string) {
    const r = this.current();
    if (r.recovery?.receiptId !== receiptId) return;
    r.recovery.stopped = true;
    this.save(r);
  }
  async markRetry(retryId: string) {
    const r = this.current();
    if (!r.recovery || r.recovery.retryId) return false;
    r.recovery.retryId = retryId;
    this.save(r);
    await this.wake();
    return true;
  }
  private async publish(r: RunRecord) {
    if (!r.published) {
      await audit(this.env, r.confirmedBy ?? r.creator, "run." + r.status, r.id, {
        workspaceId: r.workspaceId,
        eventId: r.id,
        receiptId: r[r.phase].id,
        uncertain: !!r.recovery,
      });
      await onRunComplete(
        this.env,
        r.workspaceId,
        r.id,
        r.status,
        !!r.plan.result?.hasChanges,
        !!r.stateChanged && r.status === "applied",
      );
      r = this.current();
      r.published = true;
      this.save(r);
    }
    if (r.recovery) {
      // Recovery evidence remains inspectable even after an operator retries.
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const days = Number(this.env.RUN_RETENTION_DAYS ?? 30);
    const deadline =
      Date.parse(r.timestamps[r.status.replaceAll("_", "-") + "-at"]) +
      day * (days > 0 ? days : 30);
    if (Date.now() < deadline) {
      await this.ctx.storage.setAlarm(deadline);
      return;
    }
    r.expired = true;
    this.save(r);
    if (!(await this.logs.expire())) {
      await this.wake(1_000);
      return;
    }
    const plan = r.plan.result?.savedPlan;
    if (plan)
      for (const key of [plan.planKey, plan.planJsonKey, plan.lockKey]) {
        if (key) await deleteObject(this.env, this.env.ARTIFACTS_BUCKET, key);
      }
    await this.ctx.storage.deleteAlarm();
  }
}

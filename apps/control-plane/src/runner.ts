import { DurableObject } from "cloudflare:workers";
import {
  advanceAttempt,
  type Attempt,
  type AttemptEvent,
  phaseTimeoutMs,
  startupDeadline,
  type Phase,
  type PhaseCommand,
  type PhaseResult,
  type PhaseSpec,
  type SavedPlan,
} from "@terroir-infra/runner-port";
import { getObject, putObject } from "./artifacts";
import { stageState } from "./state";
import { enabledProviders, gatewayRevision } from "./gateway";
import { authorizeExecutor, livePhase } from "./runs";
import { fail, requestLimit, run, type App, type Env } from "./platform";

export function runner(env: Env, runId: string, phase: Phase) {
  return env.RUNNERS.getByName(`runner:${phase}:${runId}`);
}

async function digest(value: Uint8Array<ArrayBuffer> | string) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

const wait = (delay: number) => new Promise<void>((resolve) => setTimeout(resolve, delay));

const inactivity = 10 * 60_000;
const requestTimeout = 30_000;
type Outcome = PhaseResult | "interrupted" | null;

export class RunnerDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // RunDO inspects the receipt even when Terraform emits no output. On
    // reactivation the VM can outlive the DO instance and its idle setting.
    const container = ctx.container;
    if (container?.running)
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(inactivity));
  }

  private attempt() {
    const attempt = this.ctx.storage.kv.get<Attempt>("attempt");
    // Unknown state cannot authorize execution or release a fence.
    if (
      attempt &&
      !["starting", "dispatched", "finished", "stopping", "stopped"].includes(attempt.status)
    )
      throw new Error("Unknown runner receipt");
    return attempt;
  }

  private advance(receiptId: string, event: AttemptEvent) {
    const next = advanceAttempt(this.attempt(), receiptId, event);
    if (next) this.ctx.storage.kv.put("attempt", next);
    return next;
  }

  private async request(path: string, body?: string, timeout = requestTimeout) {
    const init: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      body,
      signal: AbortSignal.timeout(timeout),
      redirect: "manual",
    };
    if (this.env.LOCAL_RUNNER_ORIGIN) {
      const { LOCAL_RUNNER_ORIGIN: origin, LOCAL_RUNNER_SECRET: secret, APP_ORIGIN } = this.env;
      if (
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
        !/^https?:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(APP_ORIGIN) ||
        !secret ||
        secret.length < 32
      )
        throw new Error("Invalid loopback runner configuration");
      init.headers = { authorization: "Bearer " + secret };
      return fetch(origin + path, init);
    }
    return this.ctx.container!.getTcpPort(8080).fetch("http://container" + path, init);
  }

  private async start(instance: PhaseSpec["instance"], deadline: number) {
    if (this.env.LOCAL_RUNNER_ORIGIN) return "local";
    const container = this.ctx.container;
    if (!container || !container.images.runner || container.running)
      throw new Error("Runner image unavailable or already in use");
    const image = container.images.runner;
    container.start({ image, instance: instance ?? "standard-1", enableInternet: true });
    await container.setInactivityTimeout(inactivity);
    const until = Math.min(deadline, Date.now() + 120_000);
    for (let delay = 100; container.running; delay = Math.min(2000, delay * 2)) {
      const timeout = Math.min(requestTimeout, until - Date.now());
      if (timeout <= 0) break;
      const response = await this.request("/health", undefined, timeout).catch(() => null);
      const remaining = until - Date.now();
      if (remaining <= 0) break;
      if (response?.ok) return image;
      await wait(Math.min(delay, remaining));
    }
    throw new Error("Runner did not become ready");
  }

  private async prepare(spec: PhaseSpec, relaySecret: string, phaseDeadline: number) {
    const { runId, workspaceId, phase, receiptId } = spec;
    const expires = phaseDeadline + 5 * 60_000;
    await this.ctx.storage.setAlarm(expires);
    const claim = this.attempt();
    const starting = Date.now();
    if (claim?.status !== "starting" || starting >= claim.startupDeadline)
      throw new Error("Phase canceled or startup expired");
    const imageDigest = await this.start(spec.instance, claim.startupDeadline);
    const startup = Date.now() - starting;
    if (this.attempt()?.status !== "starting") throw new Error("Phase canceled");
    // Only the daemon has both secrets. The phase token alone (also visible
    // to Terraform) cannot authorize a recovery upload after cancellation.
    const recovery =
      phase === "apply"
        ? { runId, workspaceId, proof: await digest(spec.token + "." + relaySecret), expires }
        : undefined;
    const relayHash = await digest(relaySecret);
    const providers = await enabledProviders(this.env, workspaceId, phase);
    // Compare the snapshot after resolving the provider. Epochs are unique, so
    // a transient grant enabled and then revoked cannot match the pinned set.
    if (
      Date.now() >= claim.startupDeadline ||
      (providers.epoch && !spec.gatewayRevision.split(":").includes(providers.epoch)) ||
      !(await livePhase(this.env, workspaceId, runId, phase, receiptId)) ||
      Date.now() >= claim.startupDeadline ||
      (await gatewayRevision(this.env, workspaceId)) !== spec.gatewayRevision
    )
      throw new Error("Inactive phase");
    return {
      command: JSON.stringify({
        ...spec,
        origin: this.env.APP_ORIGIN,
        maxBodyBytes: requestLimit(this.env),
        imageDigest,
        providers,
        relaySecret,
      } satisfies PhaseCommand),
      inputs: {
        startup,
        configKey: spec.configKey,
        savedPlan: spec.savedPlan,
        gatewayRevision: spec.gatewayRevision,
        relayHash,
        recovery,
      },
    };
  }

  private async finishStartupFailure(next: Attempt | null) {
    if (next?.status !== "finished") throw new Error("Phase canceled");
    await this.destroy();
    return next.result;
  }

  async execute(spec: PhaseSpec): Promise<Outcome> {
    const { receiptId } = spec;
    const prior = this.attempt();
    if (prior) {
      if (
        prior.receiptId !== receiptId ||
        prior.status === "stopping" ||
        prior.status === "stopped"
      )
        throw new Error("Phase already claimed");
      return this.inspect(receiptId);
    }

    // Claim before the first await. An eviction, timeout or lost response never
    // grants permission to send a second execute, including after a VM restart.
    const relaySecret = crypto.randomUUID();
    const phaseDeadline = spec.boundAt + phaseTimeoutMs(spec);
    const cutoff = startupDeadline(spec.boundAt, phaseDeadline);
    if (!this.advance(receiptId, { type: "claim", startupDeadline: cutoff }))
      throw new Error("Phase already claimed");
    let prepared;
    try {
      if (!Number.isFinite(cutoff) || Date.now() >= cutoff) throw new Error("Startup expired");
      prepared = await this.prepare(spec, relaySecret, phaseDeadline);
    } catch {
      return this.finishStartupFailure(this.advance(receiptId, { type: "startup-failed" }));
    }
    // Authorize dispatch after the final lookup, even between inspection polls.
    // An ambiguous POST can only be inspected.
    const inputs = { ...prepared.inputs, dispatchedAt: Date.now() };
    const next = this.advance(receiptId, { type: "dispatch", inputs });
    if (next?.status !== "dispatched") return this.finishStartupFailure(next);
    const sent = await this.request("/execute", prepared.command);
    if (!sent.ok) throw new Error("Runner refused dispatch");
    // The RunDO alarm owns reconciliation. One RPC must not stay open or
    // accumulate subrequests over the entire lifetime of an apply.
    return null;
  }

  async inspect(receiptId: string, deadline?: number): Promise<Outcome> {
    const current = this.attempt();
    if (current && current.receiptId !== receiptId) return null;
    if (!current || current.status === "starting") {
      const cutoff = current?.startupDeadline ?? deadline;
      if (cutoff === undefined || Date.now() < cutoff) return null;
      // Finish synchronously before a delayed claim or startup can dispatch.
      // Only a receipt that never crossed the POST fence can take this path.
      if (!current && !this.advance(receiptId, { type: "claim", startupDeadline: cutoff }))
        return null;
      return this.finishStartupFailure(this.advance(receiptId, { type: "startup-failed" }));
    }
    if (current.status === "finished") return current.result;
    if (current.status === "stopped") return "interrupted";
    if (current.status !== "dispatched") return null;
    if (!this.env.LOCAL_RUNNER_ORIGIN && this.ctx.container?.running === false)
      return "interrupted";
    const queriedAt = Date.now();
    const response = await this.request("/result/" + encodeURIComponent(receiptId));
    if (response.status === 202) return null;
    // A Workflow replay and an alarm can inspect together. A durable
    // result outranks a late response from the retiring container.
    const latest = this.attempt();
    if (latest?.status === "finished") return latest.result;
    if (latest?.status !== "dispatched") return null;
    // An early GET can outrun the execute POST. After the request budget
    // plus grace, a missing command warrants a stop, never a safe retry.
    if (response.status === 410) return "interrupted";
    if (response.status === 404)
      return current.dispatchedAt !== undefined &&
        queriedAt >= current.dispatchedAt + 2 * requestTimeout
        ? "interrupted"
        : null;
    if (!response.ok) throw new Error("Runner outcome unknown");
    const result = await response.json<PhaseResult>();
    result.timing = { ...result.timing, startup: current.startup };
    if (!this.advance(receiptId, { type: "finish", result })) return null;
    await this.destroy();
    return result;
  }

  private async destroy() {
    if (!this.env.LOCAL_RUNNER_ORIGIN && this.ctx.container?.running)
      await this.ctx.container.destroy();
    await this.ctx.storage.deleteAlarm();
  }

  async cancel(receiptId: string, force: boolean): Promise<boolean> {
    const next = this.advance(receiptId, { type: "stop", force, now: Date.now() });
    if (!next) return false;
    if (next.status === "stopping" && !this.env.LOCAL_RUNNER_ORIGIN && !this.ctx.container)
      return false;
    if (
      next.status === "stopping" &&
      (this.env.LOCAL_RUNNER_ORIGIN || (this.ctx.container?.running && !next.force))
    ) {
      const response = await this.request(
        "/cancel/" + encodeURIComponent(receiptId),
        JSON.stringify({ force: next.force }),
        // Check for escalation while the original interrupt drains.
        next.force ? requestTimeout : 5_000,
      ).catch(() => null);
      // A timeout is not termination evidence. Keep only the recovery permit
      // while the daemon drains, until the next cancel call or hard deadline.
      if (!response?.ok) return false;
    }
    await this.destroy();
    if (next.status === "stopping") this.advance(receiptId, { type: "stopped" });
    return true;
  }

  recoveryTarget(runId: string, proof: string) {
    const current = this.attempt();
    if (current?.status !== "dispatched" && current?.status !== "stopping") return null;
    const permit = current.recovery;
    if (!permit || permit.runId !== runId || permit.expires <= Date.now() || permit.proof !== proof)
      return null;
    return { workspaceId: permit.workspaceId, receiptId: current.receiptId };
  }

  async alarm() {
    const current = this.attempt();
    if (current && !(await this.cancel(current.receiptId, true)))
      throw new Error("Runner termination unconfirmed");
  }

  // Expose only the admitted immutable inputs. A provider also has the
  // backend token, so relay access additionally requires the daemon nonce.
  async inputs(receiptId: string, relayHash: string) {
    const attempt = this.attempt();
    if (
      attempt?.status !== "dispatched" ||
      attempt.receiptId !== receiptId ||
      attempt.relayHash !== relayHash
    )
      return null;
    return {
      gatewayRevision: attempt.gatewayRevision,
      config: attempt.configKey,
      plan: attempt.savedPlan?.planKey,
      lock: attempt.savedPlan?.lockKey,
    };
  }
}

async function readBody(request: Request, limit: number) {
  const length = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length < 0 || length > limit)
    fail(413, "Invalid artifact size");
  const bytes = new Uint8Array(length);
  let offset = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    if (offset + chunk.length > length) fail(413, "Invalid artifact size");
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== length) fail(400, "Incomplete artifact");
  return bytes;
}

export function planArtifacts(workspaceId: string, runId: string, receiptId: string) {
  const prefix = `runs/${workspaceId}/${runId}/${receiptId}/`;
  return { plan: prefix + "plan", "plan-json": prefix + "plan-json", lock: prefix + "lock" };
}

// The runner reports digests. Objects are named by the receipt alone, so a
// result cannot select an object of another run or workspace.
export function publishedPlan(
  { id, workspaceId, plan }: { id: string; workspaceId: string; plan: { id: string } },
  saved: SavedPlan,
): SavedPlan {
  const keys = planArtifacts(workspaceId, id, plan.id);
  return {
    ...saved,
    planKey: keys.plan,
    planJsonKey: keys["plan-json"],
    lockKey: saved.lockKey === null ? null : keys.lock,
  };
}

export function registerRunner(app: App) {
  app.all("/internal/executor/v1/:kind", async (c) => {
    const request = c.req.raw;
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const kind = c.req.param("kind");
    const secret = request.headers.get("x-runner-secret");
    if (!token || !secret) fail(401, "Executor authentication required");
    if (request.method === "PUT" && kind === "recovery") {
      // Unlike ordinary executor calls, staging is allowed during graceful
      // shutdown, after WorkspaceDO revokes all other bearer authority.
      const runId = request.headers.get("x-terroir-run") ?? "";
      if (!/^run-[a-zA-Z0-9]{16,64}$/.test(runId)) fail(403, "Missing recovery grant");
      const permit = await runner(c.env, runId, "apply").recoveryTarget(
        runId,
        await digest(token + "." + secret),
      );
      if (!permit) fail(403, "Inactive recovery grant");
      await stageState(c.env, permit.workspaceId, runId, permit.receiptId, request);
      return new Response(null, { status: 204 });
    }
    const grant = await authorizeExecutor(c.env, token);
    if (!grant) fail(401, "Executor authentication required");
    const { runId, phase, receiptId, workspaceId } = grant;
    const inputs = await runner(c.env, runId, phase).inputs(receiptId, await digest(secret));
    if (!inputs) fail(403, "Inactive runner");
    if (request.method === "POST" && kind === "preflight") {
      // The image, Terraform binary and providers can all take time to load.
      if (
        !(await livePhase(c.env, workspaceId, runId, phase, receiptId)) ||
        grant.gatewayRevision !== inputs.gatewayRevision ||
        (phase === "plan" && (await gatewayRevision(c.env, workspaceId)) !== inputs.gatewayRevision)
      )
        fail(403, "Phase authorization changed");
      if (phase === "apply" && !(await run(c.env, runId).preflightApply(receiptId)))
        fail(403, "The approved plan is stale or the apply is no longer active");
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && kind === "logs") {
      const seq = Number(request.headers.get("x-log-sequence"));
      if (!Number.isSafeInteger(seq) || seq < 0) fail(400, "Invalid log sequence");
      const chunk = new TextDecoder().decode(await readBody(request, 64 * 1024));
      await run(c.env, runId).appendLog(phase, receiptId, chunk, seq);
      return new Response(null, { status: 204 });
    }
    const bucket = c.env.ARTIFACTS_BUCKET;
    if (request.method === "GET" && (kind === "config" || kind === "plan" || kind === "lock")) {
      const key = inputs[kind];
      const bytes = key && (await getObject(c.env, bucket, key));
      if (!bytes) fail(404, "Artifact unavailable");
      return new Response(bytes, { headers: { "cache-control": "no-store" } });
    }
    if (
      phase === "plan" &&
      request.method === "PUT" &&
      (kind === "plan" || kind === "plan-json" || kind === "lock")
    ) {
      const bytes = await readBody(request, 32 * 1024 * 1024);
      if (!bytes.length) fail(422, "Empty artifact");
      if (!(await livePhase(c.env, workspaceId, runId, phase, receiptId)))
        fail(403, "Inactive phase");
      const key = planArtifacts(workspaceId, runId, receiptId)[kind];
      await putObject(c.env, bucket, key, bytes);
      return Response.json({ key, digest: await digest(bytes) });
    }
    fail(403, "Unsupported executor operation");
  });
}

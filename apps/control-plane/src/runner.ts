import { DurableObject } from "cloudflare:workers";
import type { Phase, PhaseCommand, PhaseResult, PhaseSpec } from "@terroir/runner-port";
import { getObject, putObject } from "./artifacts";
import { stageState } from "./state";
import { enabledProviders, gatewayRevision } from "./gateway";
import { authorizeExecutor, livePhase } from "./runs";
import { fail, run, type App, type Env } from "./platform";

export function runner(env: Env, runId: string, phase: Phase) {
  return env.RUNNERS.getByName(`runner:${phase}:${runId}`);
}

interface Attempt {
  receiptId: string;
  startup?: number;
  configKey?: string;
  savedPlan?: PhaseSpec["savedPlan"];
  relayHash?: string;
  gatewayRevision?: string;
  recovery?: { runId: string; workspaceId: string; proof: string; expires: number };
  canceled?: boolean;
  result?: PhaseResult;
}

async function digest(value: Uint8Array<ArrayBuffer> | string) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

const wait = (delay: number) => new Promise<void>((resolve) => setTimeout(resolve, delay));

export class RunnerDO extends DurableObject<Env> {
  private attempt() {
    return this.ctx.storage.kv.get<Attempt>("attempt");
  }

  private async request(path: string, body?: string) {
    const init: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      body,
      signal: AbortSignal.timeout(30_000),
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

  private async start(instance: PhaseSpec["instance"]) {
    if (this.env.LOCAL_RUNNER_ORIGIN) return "local";
    const container = this.ctx.container;
    if (!container || !container.images.runner || container.running)
      throw new Error("Runner image unavailable or already in use");
    const image = container.images.runner;
    container.start({ image, instance: instance ?? "standard-1", enableInternet: true });
    await container.setInactivityTimeout(180_000);
    const until = Date.now() + 120_000;
    for (
      let delay = 100;
      Date.now() < until && container.running;
      delay = Math.min(2000, delay * 2)
    ) {
      const response = await this.request("/health").catch(() => null);
      if (response?.ok) return image;
      await wait(delay);
    }
    throw new Error("Runner did not become ready");
  }

  private async prepare(spec: PhaseSpec, relaySecret: string): Promise<PhaseCommand> {
    const { runId, workspaceId, phase, receiptId } = spec;
    const expires = Date.now() + (phase === "plan" ? 65 : 125) * 60_000;
    const relayHash = await digest(relaySecret);
    // Only the daemon has both secrets. The phase token alone (also visible to
    // Terraform) must never authorize a recovery upload after cancellation.
    const recovery =
      phase === "apply"
        ? {
            runId,
            workspaceId,
            proof: await digest(spec.token + "." + relaySecret),
            expires,
          }
        : undefined;
    if (this.attempt()?.canceled) throw new Error("Phase canceled");
    this.ctx.storage.kv.put("attempt", {
      receiptId,
      configKey: spec.configKey,
      savedPlan: spec.savedPlan,
      gatewayRevision: spec.gatewayRevision,
      relayHash,
      recovery,
    });
    await this.ctx.storage.setAlarm(expires);
    if (this.attempt()?.canceled) throw new Error("Phase canceled");
    const starting = Date.now();
    const imageDigest = await this.start(spec.instance);
    const attempt = this.attempt();
    if (!attempt || attempt.canceled) throw new Error("Phase canceled");
    this.ctx.storage.kv.put("attempt", { ...attempt, startup: Date.now() - starting });
    const providers = await enabledProviders(this.env, workspaceId, phase);
    // Compare the snapshot after resolving the provider. Epochs are unique, so
    // a transient grant enabled and then revoked cannot match the pinned set.
    if (
      (providers.epoch && !spec.gatewayRevision.split(":").includes(providers.epoch)) ||
      !(await livePhase(this.env, workspaceId, runId, phase, receiptId)) ||
      (await gatewayRevision(this.env, workspaceId)) !== spec.gatewayRevision ||
      this.attempt()?.canceled
    )
      throw new Error("Inactive phase");
    return { ...spec, origin: this.env.APP_ORIGIN, imageDigest, providers, relaySecret };
  }

  async execute(spec: PhaseSpec): Promise<PhaseResult> {
    const { receiptId } = spec;
    const prior = this.attempt();
    if (prior) {
      if (prior.receiptId !== receiptId || prior.canceled) throw new Error("Phase already claimed");
      const result = await this.inspect(receiptId);
      if (result) return result;
      throw new Error("Phase outcome pending");
    }

    // Claim before the first await. An eviction, timeout or lost response never
    // grants permission to send a second execute, including after a VM restart.
    const relaySecret = crypto.randomUUID();
    this.ctx.storage.kv.put("attempt", { receiptId });
    let command: PhaseCommand;
    try {
      command = await this.prepare(spec, relaySecret);
    } catch {
      if (this.attempt()?.canceled) throw new Error("Phase canceled");
      const result: PhaseResult = {
        started: false,
        exitCode: 1,
        hasChanges: false,
        resourceAdditions: 0,
        resourceChanges: 0,
        resourceDestructions: 0,
        resourceImports: 0,
        resourceReplacements: 0,
        error: "Runner startup failed or authorization changed. Queue a fresh plan.",
      };
      this.ctx.storage.kv.put("attempt", { receiptId, result });
      await this.destroy();
      return result;
    }
    // Keep dispatch outside prepare. An ambiguous POST can only be inspected.
    if (this.attempt()?.canceled) throw new Error("Phase canceled");
    const sent = await this.request("/execute", JSON.stringify(command));
    if (!sent.ok) throw new Error("Runner refused dispatch");
    for (let delay = 250; ; delay = Math.min(delay * 2, 10_000)) {
      await wait(delay);
      const result = await this.inspect(receiptId);
      if (result) return result;
      if (this.attempt()?.canceled) throw new Error("Phase canceled");
    }
  }

  async inspect(receiptId: string): Promise<PhaseResult | null> {
    const current = this.attempt();
    if (!current || current.receiptId !== receiptId) return null;
    if (current.result) return current.result;
    if (current.canceled) return null;
    const response = await this.request("/result/" + encodeURIComponent(receiptId));
    if (response.status === 202) return null;
    if (!response.ok) throw new Error("Runner outcome unknown");
    const result = await response.json<PhaseResult>();
    result.timing = { ...result.timing, startup: current.startup };
    if (this.attempt()?.canceled) return null;
    this.ctx.storage.kv.put("attempt", { receiptId, result });
    await this.destroy();
    return result;
  }

  private async destroy() {
    if (!this.env.LOCAL_RUNNER_ORIGIN && this.ctx.container?.running)
      await this.ctx.container.destroy();
    await this.ctx.storage.deleteAlarm();
  }

  async cancel(receiptId: string, force: boolean): Promise<boolean> {
    const current = this.attempt();
    if (current && current.receiptId !== receiptId) return false;
    const stopped = { receiptId, canceled: true, result: current?.result };
    const recovery = force ? undefined : current?.recovery;
    if (recovery) recovery.expires = Math.min(recovery.expires, Date.now() + 5 * 60_000);
    this.ctx.storage.kv.put("attempt", { ...stopped, recovery });
    if (
      current &&
      !current.result &&
      (this.env.LOCAL_RUNNER_ORIGIN || (this.ctx.container?.running && !force))
    ) {
      const response = await this.request(
        "/cancel/" + encodeURIComponent(receiptId),
        JSON.stringify({ force }),
      ).catch(() => null);
      // A timeout is not termination evidence. Keep only the recovery permit
      // while the daemon drains, until the next cancel call or hard deadline.
      if (!response?.ok) return false;
    }
    this.ctx.storage.kv.put("attempt", stopped);
    await this.destroy();
    return true;
  }

  recoveryTarget(runId: string, proof: string) {
    const current = this.attempt();
    const permit = current?.recovery;
    if (
      !current ||
      !permit ||
      permit.runId !== runId ||
      permit.expires <= Date.now() ||
      permit.proof !== proof
    )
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
    if (!attempt || attempt.receiptId !== receiptId || attempt.relayHash !== relayHash) return null;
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
        (await gatewayRevision(c.env, workspaceId)) !== inputs.gatewayRevision
      )
        fail(403, "Phase authorization changed");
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
      ["plan", "plan-json", "lock"].includes(kind)
    ) {
      const bytes = await readBody(request, 32 * 1024 * 1024);
      if (!(await livePhase(c.env, workspaceId, runId, phase, receiptId)))
        fail(403, "Inactive phase");
      const key = `runs/${workspaceId}/${runId}/${receiptId}/${kind}`;
      await putObject(c.env, bucket, key, bytes);
      return Response.json({ key, digest: await digest(bytes) });
    }
    fail(403, "Unsupported executor operation");
  });
}

import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../tests/d1";
import worker from "./index";
import { bootstrapStatus, issueManagement, newToken } from "./identity/credentials";
import { publicKeyForSeed, sha256Hex } from "@terroir-infra/crypto";
import type { RunRecord } from "./runs/model";
import type { Install } from "./state/install";
import type { Env } from "./platform";
import { claimUpgradeConfig, claimUpgradeRun, currentUpgrade } from "./state/gate";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));

vi.mock("./state/resources", async (load) => ({
  ...(await load<typeof import("./state/resources")>()),
  currentOutputs: async () => [
    { attributes: { name: "terroir_version", value: "0.0.51" } },
    { attributes: { name: "gateway_manifest", value: { version: 1, grants: [] } } },
  ],
}));

function session(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      const bind = (...args: SQLInputValue[]) => ({
        first(column?: string) {
          const row = stmt.get(...args);
          return column ? row?.[column] : row;
        },
        all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: stmt.run(...args) }),
      });
      return { ...bind(), bind };
    },
    batch: (queries: { all(): unknown }[]) => queries.map((q) => q.all()),
  } as unknown as D1DatabaseSession;
}

test("a stale owner request or interrupted apply cannot reopen admission or claim a second upgrade run", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(directorySchema);
    db.exec(`INSERT INTO workspaces(id,name,project_id,settings)
      SELECT 'ws-test','platform-bootstrap',id,'{"globalRemoteState":false,"projectRemoteState":false,"assessmentsEnabled":false}' FROM projects;
      INSERT INTO users(id,email,subject) VALUES ('u','owner@test.org','owner'),('v','user@test.org','member')`);
    const primary = session(db);
    const issue = async (subject: string) => {
      const token = await newToken(primary, "user", subject, null, null);
      await token.insert.run();
      return "Bearer " + token.token;
    };
    const owner = await issue("u");
    const member = await issue("v");
    const release = "0.0.51";
    const workspaceId = "ws-test";
    const configDigest = "b".repeat(64);
    const gatewayDigest = createHash("sha256").update('{"version":1,"grants":[]}').digest("hex");
    let busy = true;
    let pending = false;
    const execution = {
      workspaceId,
      bootstrap: true,
      status: "applying",
      config: { id: "cv-test", digest: configDigest },
      creator: { id: "u" },
      confirmedBy: { id: "u", owner: true, kind: "user" },
      apply: { id: "receipt" },
    };
    const gateway = { digest: gatewayDigest, version: "0.0.1" };
    const env = {
      APP_ORIGIN: "https://tf.test.org",
      OWNER_EMAIL: "owner@test.org",
      TERROIR_VERSION: "0.0.1",
      DB: { withSession: () => primary },
      AUDIT: { getByName: () => ({ begin: () => {}, finish: () => {}, record: () => {} }) },
      ORG_HUB: { getByName: () => ({ notify: async () => {} }) },
      WORKSPACES: {
        getByName: () => ({
          busy: () => busy,
          deploymentBlocker: () => null,
          stateInfo: () => ({
            head: { id: "sv-a", receiptId: "receipt" },
            locked: false,
            markerPending: pending,
          }),
        }),
      },
      RUNS: { getByName: () => ({ snapshot: () => execution }) },
      OIDC_GATEWAY: { describe: async () => gateway },
      ASSETS: { fetch: async () => new Response("site") },
    } as unknown as Env;
    function call(path: string, method = "GET", body?: unknown, authorization = owner) {
      return worker.fetch(
        new Request(env.APP_ORIGIN + path, {
          method,
          headers: { authorization },
          body: body ? JSON.stringify(body) : undefined,
        }) as Parameters<typeof worker.fetch>[0],
        env,
        {} as ExecutionContext,
      );
    }
    const path = "/api/v1/admin/upgrade";
    const post = (body: unknown) => call(path, "POST", body);
    const start = { action: "begin", workspaceId, release, releaseDigest: "a".repeat(64) };
    expect((await call(path, "POST", start, member)).status).toBe(403);
    env.BOOTSTRAP_TOKEN_HASH = "setup";
    expect((await post(start)).status).toBe(409);
    delete env.BOOTSTRAP_TOKEN_HASH;
    expect((await post(start)).status).toBe(200);
    expect((await call("/")).status).toBe(503);
    expect((await call("/api/v1/admin/maintenance", "PUT", { enabled: false })).status).toBe(503);
    expect((await call("/api/v2/runs", "POST", {})).status).toBe(503);
    const active = (await currentUpgrade(env))!;
    const step = (action: string) =>
      post({ action, id: active.id, revision: active.revision, configDigest, gatewayDigest });
    expect((await step("drained")).status).toBe(409);
    busy = false;
    expect((await step("drained")).status).toBe(200);
    expect((await step("configure")).status).toBe(409);
    env.TERROIR_VERSION = release;
    expect((await step("configure")).status).toBe(200);
    const before = (await currentUpgrade(env))!;
    await claimUpgradeConfig(env, before, "cv-test");
    await expect(claimUpgradeConfig(env, before, "cv-other")).rejects.toThrow();
    const bound = (await currentUpgrade(env))!;
    await claimUpgradeRun(env, bound, "run-test");
    await expect(claimUpgradeRun(env, bound, "run-other")).rejects.toThrow();
    expect((await step("retry")).status).toBe(409);
    expect((await step("verify")).status).toBe(409);
    execution.status = "applied";
    pending = true;
    expect((await step("verify")).status).toBe(409);
    pending = false;
    expect((await step("verify")).status).toBe(200);
    expect((await step("finish")).status).toBe(409);
    gateway.version = release;
    expect((await step("finish")).status).toBe(200);
    await expect((await call(path)).json()).resolves.toMatchObject({
      upgrade: null,
      completed: { id: active.id, phase: "complete" },
    });
    expect((await call("/")).status).toBe(200);
    expect((await step("finish")).status).toBe(409);
  } finally {
    db.close();
  }
});

test("only the pinned owner run can manage an empty installation and verification cannot apply", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(directorySchema);
    db.exec(
      "INSERT INTO users(id,email,subject) VALUES('u','owner@test.org','owner'),('v','member@test.org','member')",
    );
    const sql = session(db);
    async function token(user: string) {
      const t = await newToken(sql, "user", user, null, null);
      await t.insert.run();
      return "Bearer " + t.token;
    }
    const owner = await token("u");
    const member = await token("v");
    const installationId = "a".repeat(32);
    const seed = Buffer.alloc(32, 1).toString("base64");
    const fingerprint = sha256Hex(publicKeyForSeed(seed));
    const configDigest = "a".repeat(64);
    const executions = new Map<string, RunRecord>();
    let markerPending = false;
    let head: { id: string; receiptId: string } | null = null;
    let cv: Record<string, unknown> = {};
    const env = {
      APP_ORIGIN: "https://tf.test.org",
      OWNER_EMAIL: "owner@test.org",
      TERROIR_INSTALL_ID: installationId,
      TERROIR_KEY_FINGERPRINT: fingerprint,
      PQ_KEK_PRIV_V1: { get: async () => seed },
      DB: { withSession: () => sql },
      AUDIT: { getByName: () => ({ begin() {}, finish() {}, record() {} }) },
      ORG_HUB: { getByName: () => ({ async notify() {} }) },
      RUN_LIMIT: { limit: async () => ({ success: true }) },
      WORKSPACES: {
        getByName: () => ({
          stateInfo: () => ({ head, locked: false, markerPending }),
          busy: () => false,
          head: () => head,
          readRecord: (name: string) => ({
            version: 0,
            value: name === "configuration-publications" ? cv : null,
          }),
          compareAndSet: () => true,
          generation: () => 0,
          recovery: () => null,
          livePhase: () => true,
        }),
      },
      RUNS: {
        getByName: (key: string) => ({
          snapshot: () => executions.get(key) ?? null,
          start: (r: RunRecord) => {
            if (executions.has(key)) return false;
            executions.set(key, r);
            return true;
          },
        }),
      },
    } as unknown as Env;
    const call = (
      action: string,
      args = {},
      authorization = owner,
      path = "/api/v1/admin/install",
    ) =>
      worker.fetch(
        new Request(env.APP_ORIGIN + path, {
          method: "POST",
          headers: { authorization },
          body: JSON.stringify({ action, installationId, ...args }),
        }) as Parameters<typeof worker.fetch>[0],
        env,
        {} as ExecutionContext,
      );
    expect((await call("prepare", {}, member)).status).toBe(403);
    env.TERROIR_KEY_FINGERPRINT = "b".repeat(64);
    expect((await call("prepare")).status).toBe(409);
    env.TERROIR_KEY_FINGERPRINT = fingerprint;
    async function post(action: string, args = {}) {
      const response = await call(action, args);
      const data = (await response.json()) as Install;
      expect(response.status, JSON.stringify(data)).toBe(200);
      return data;
    }
    const reserved = await post("prepare");
    expect(await post("prepare")).toEqual(reserved);
    const workspaceId = reserved.workspaceId;
    expect(workspaceId).toMatch(/^ws-[1-9A-HJ-NP-Za-km-z]{16}$/);
    const configurationId = "cv-0123456789abcdef-" + workspaceId;
    cv = {
      [configurationId]: {
        cv: { id: configurationId, workspaceId, creator: "u", digest: configDigest },
      },
    };
    const ordinary = {
      data: {
        relationships: {
          workspace: { data: { id: workspaceId } },
          "configuration-version": { data: { id: configurationId } },
        },
      },
    };
    expect((await call("", ordinary, owner, "/api/v2/runs")).status).toBe(409);
    const pin = await post("run", { configurationId, configDigest });
    // Lose the actor dispatch reply before creation. Resume reuses the claim.
    executions.clear();
    expect(await post("run", { configDigest })).toEqual(pin);
    expect(await post("run", { configDigest })).toEqual(pin);
    expect((await call("run", { configDigest: "b".repeat(64) })).status).toBe(409);
    const retry = {
      expectedRunId: pin.runId,
      reason: "Corrected provider settings",
      configurationId,
      configDigest,
    };
    expect((await call("retry", retry)).status).toBe(409);
    executions.get("run:" + pin.runId)!.status = "errored";
    const replacement = await post("retry", retry);
    expect(replacement.runId).not.toBe(pin.runId);
    expect((await call("retry", retry)).status).toBe(422);
    const initial = executions.get("run:" + replacement.runId)!;
    const grant = (r: RunRecord, scope = false) =>
      issueManagement(env, workspaceId, r.id, r.phase, r[r.phase].id, 60, scope);
    Object.assign(initial, { status: "planning", pins: { head: null } });
    Object.assign(initial.plan.dispatch, { stage: "bound" });
    await expect(grant(initial)).resolves.toMatch(/^tfc_mgmt_/);
    initial.status = "applying";
    initial.phase = "apply";
    Object.assign(initial.apply.dispatch, { stage: "bound" });
    await expect(grant(initial)).rejects.toThrow();
    initial.confirmedBy = initial.creator;
    await expect(grant(initial, true)).rejects.toThrow();
    await expect(grant(initial)).resolves.toMatch(/^tfc_mgmt_/);
    head = { id: "sv-a", receiptId: initial.apply.id };
    initial.status = "applied";
    markerPending = true;
    expect((await call("verify")).status).toBe(409);
    markerPending = false;
    expect(await bootstrapStatus(env)).toBe("local");
    delete env.TERROIR_INSTALL_ID;
    await expect(bootstrapStatus(env)).rejects.toThrow();
    env.TERROIR_INSTALL_ID = installationId;
    const verification = await post("verify");
    expect(await post("verify")).toEqual(verification);
    const check = executions.get("run:" + verification.verifyRunId)!;
    Object.assign(check, {
      status: "applying",
      phase: "apply",
      pins: { head },
      confirmedBy: check.creator,
    });
    Object.assign(check.apply.dispatch, { stage: "bound" });
    await expect(grant(check)).rejects.toThrow();
    expect((await call("complete")).status).toBe(409);
    Object.assign(check, { status: "planned_and_finished", phase: "plan" });
    Object.assign(check.plan, { result: { hasChanges: false } });
    expect((await post("complete")).verified).toBe(true);
    expect(await bootstrapStatus(env)).toBe("cutover");
    expect((await call("run", { configDigest })).status).toBe(409);
  } finally {
    db.close();
  }
});

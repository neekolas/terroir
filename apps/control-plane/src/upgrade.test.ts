import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../tests/d1";
import worker from "./index";
import { newToken } from "./identity/credentials";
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

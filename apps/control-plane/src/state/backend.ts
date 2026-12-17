import { fail, workspace, type App, type Ctx, type Principal, type Env } from "../platform";
import { authorizeExecutor } from "../runs";
import { audit } from "../events";
import { putObject } from "../artifacts";
import { digest, rawKey, inspect, fetchMetadata, parse } from "./snapshot";
import { readBounded, decode, readRaw, commit } from "./uploads";

async function executor(c: Ctx, ws: string, write: boolean) {
  const auth = c.req.header("Authorization") ?? "";
  if (!/^Basic [a-zA-Z0-9+/]+=*$/i.test(auth)) fail(401, "Basic authentication required");
  let credentials: string;
  try {
    credentials = atob(auth.slice(6));
  } catch {
    fail(401, "Invalid credentials");
  }
  if (!credentials.startsWith("run:")) fail(401, "Invalid credentials");
  const token = credentials.slice(4);
  const grant = await authorizeExecutor(c.env, token);
  if (!grant || grant.workspaceId !== ws) fail(401, "Executor grant expired");
  const stub = workspace(c.env, ws);
  const active = await stub.executor(grant.runId, await digest(new TextEncoder().encode(token)));
  if (!active || active.receiptId !== grant.receiptId || active.phase !== grant.phase)
    fail(401, "Executor is inactive");
  if (write && active.phase !== "apply") fail(403, "Plan is read only");
  const actor: Principal = {
    id: active.runId,
    kind: "executor",
    name: "Terraform",
    owner: false,
    tokenId: active.receiptId,
    scope: active.phase,
    workspaceId: ws,
  };
  return { stub, actor, ...active };
}
export async function stageState(
  env: Env,
  ws: string,
  runId: string,
  receiptId: string,
  bytes: Uint8Array,
) {
  const stub = workspace(env, ws);
  if (!(await stub.livePhase(runId, "apply", receiptId))) fail(403, "Executor is inactive");
  const actor: Principal = {
    id: runId,
    kind: "executor",
    name: "Terraform",
    owner: false,
    tokenId: receiptId,
    scope: "apply",
    workspaceId: ws,
  };
  const evidence = await inspect(bytes);
  const ticket = await stub.reserveRecovery(ws, actor, receiptId, evidence);
  if (!ticket) fail(403, "Executor is inactive");
  if ("publishedId" in ticket) {
    const prior = await stub.version(ws, ticket.publishedId);
    if (!prior?.failure) fail(503, "Recovery staging unavailable");
    return prior;
  }
  await putObject(env, env.STATE_BUCKET, rawKey(ws, ticket.id), bytes);
  const item =
    (await stub.finishWrite(ticket.id, evidence.sha256, true)) ??
    (await stub.version(ws, ticket.id));
  if (!item?.failure) fail(503, "Recovery staging unavailable");
  return item;
}

export function registerBackend(app: App) {
  const path = "/internal/tf-http-backend/v1/workspaces/:wsId";
  app.get(path + "/state", async (c) => {
    const ws = c.req.param("wsId")!;
    const { stub, actor, runId, receiptId, phase, headId } = await executor(c, ws, false);
    const stateId = phase === "apply" ? (await stub.head())?.id : headId;
    if (!stateId) return new Response(null, { status: 204 });
    const item = await stub.version(ws, stateId);
    if (!item || item.failure) fail(503, "Pinned state unavailable");
    const raw = await readRaw(c.env, item);
    await audit(c.env, actor, "state.executor-read", item.id, {
      workspaceId: ws,
      runId,
      receiptId,
    });
    if (!(await stub.livePhase(runId, phase, receiptId))) fail(403, "Execution stopped");
    return new Response(raw as Uint8Array<ArrayBuffer>, {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  });
  app.post(path + "/lock", async (c) => {
    const { actor, receiptId, stub } = await executor(c, c.req.param("wsId")!, true);
    const info = parse(await readBounded(c.req.raw, 16_384));
    if (typeof info.ID !== "string" || !info.ID) fail(422, "Lock ID required");
    const result = await stub.backendLock(receiptId, actor, info);
    if (result.denied) fail(403, "Execution stopped");
    if (result.conflict) return Response.json(result.conflict, { status: 423 });
    return new Response(null);
  });
  app.delete(path + "/unlock", async (c) => {
    const { stub, receiptId } = await executor(c, c.req.param("wsId")!, true);
    const { ID } = parse(await readBounded(c.req.raw, 16_384));
    if (typeof ID !== "string" || !(await stub.backendUnlock(receiptId, ID)))
      fail(409, "Lock mismatch");
    return new Response(null);
  });
  app.post(path + "/state", async (c) => {
    const ws = c.req.param("wsId")!;
    const { actor, runId, receiptId, stub } = await executor(c, ws, true);
    const lockId = c.req.query("ID");
    if (!lockId || c.req.queries("ID")?.length !== 1) fail(409, "Lock ID required");
    const expectedGeneration = await stub.lockGeneration();
    const bytes = await readBounded(c.req.raw);
    const contentMd5 = c.req.header("Content-MD5");
    const md5 = contentMd5
      ? [...decode(contentMd5)].map((b) => b.toString(16).padStart(2, "0")).join("")
      : await digest(bytes, "MD5");
    const sha256 = await digest(bytes);
    const head = await stub.head();
    const prior =
      head?.receiptId === receiptId && head.sha256 === sha256
        ? head
        : await fetchMetadata(c.env, `state/${ws}/receipts/${receiptId}/${sha256}.json`);
    if (prior && prior.md5 === md5) {
      if (!(await stub.ownsLock(receiptId, lockId))) fail(409, "Lock mismatch");
      // A repeated earlier checkpoint must never move the head.
      await stub.version(ws, prior.id);
      return new Response(null);
    }
    const ticket =
      expectedGeneration &&
      (await stub.reserve({
        workspaceId: ws,
        actor,
        receiptId,
        runId,
        lockId,
        expectedGeneration,
        force: false,
        lineage: null,
        serial: null,
        md5,
        outputsHash: null,
      }));
    if (!ticket) {
      await stageState(c.env, ws, runId, receiptId, bytes);
      fail(409, "Lock mismatch");
    }
    await commit(c.env, ticket, bytes);
    return new Response(null);
  });
}

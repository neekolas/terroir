import { fail, workspace, type App, type Ctx, type Principal, type Env } from "../platform";
import { authorizeExecutor } from "../runs";
import { audit } from "../events";
import { readRaw, withUpload, type Upload, type Source } from "./stream";
import { digest, rawKey, type Evidence, type StateHead, fetchMetadata, parse } from "./snapshot";
import { readBounded, decode, commitPrepared } from "./uploads";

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
  source: Source,
) {
  // On a first interrupted apply Terraform may write errored.tfstate
  // before assigning a lineage. Preserve that evidence for manual repair.
  return withUpload(env, ws, source, "recovery", async (file) =>
    stagePrepared(env, ws, runId, receiptId, file, await file.evidence()),
  );
}
async function stagePrepared(
  env: Env,
  ws: string,
  runId: string,
  receiptId: string,
  file: Upload,
  evidence: Evidence,
) {
  const stub = workspace(env, ws);
  if (!(await stub.canStage(runId, receiptId))) fail(403, "Executor is inactive");
  const actor: Principal = {
    id: runId,
    kind: "executor",
    name: "Terraform",
    owner: false,
    tokenId: receiptId,
    scope: "apply",
    workspaceId: ws,
  };

  const ticket = await stub.reserveRecovery(ws, actor, receiptId, evidence);
  if (!ticket) fail(403, "Executor is inactive");
  if ("publishedId" in ticket) {
    const prior = await stub.version(ws, ticket.publishedId);
    if (!prior?.failure) fail(503, "Recovery staging unavailable");
    return prior;
  }
  await file.save(rawKey(ws, ticket.id));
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

    await audit(c.env, actor, "state.executor-read", item.id, {
      workspaceId: ws,
      runId,
      receiptId,
    });
    if (!(await stub.livePhase(runId, phase, receiptId))) fail(403, "Execution stopped");
    return new Response(await readRaw(c.env, item), {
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
    return withUpload(c.env, ws, c.req.raw, "checkpoint", async (file) => {
      const evidence = await file.evidence();
      if (evidence.diagnosticOnly || evidence.projectionTooLarge) {
        if (!(await stub.ownsLock(receiptId, lockId, expectedGeneration)))
          fail(409, "Lock mismatch");
        await stagePrepared(c.env, ws, runId, receiptId, file, evidence);
        fail(
          evidence.projectionTooLarge ? 413 : 422,
          "Checkpoint could not be validated. Diagnostic copy retained.",
        );
      }
      const contentMd5 = c.req.header("Content-MD5");
      const md5 = contentMd5
        ? [...decode(contentMd5)].map((b) => b.toString(16).padStart(2, "0")).join("")
        : evidence.md5;
      const sha256 = evidence.sha256;
      const acknowledged = async (head: StateHead | null) => {
        // An executor advances serials strictly. Only an earlier checkpoint
        // from the same apply needs the archived receipt lookup.
        if (head?.receiptId !== receiptId || head.serial < evidence.serial) return false;
        const prior =
          head.serial === evidence.serial
            ? head
            : await fetchMetadata(c.env, `state/${ws}/receipts/${receiptId}/${sha256}.json`);
        if (!prior || prior.md5 !== md5 || prior.sha256 !== sha256 || prior.receiptId !== receiptId)
          return false;
        // Complete any interrupted publication before acknowledging the POST.
        const version = await stub.version(ws, prior.id);
        if (!version || version.failure || version.sha256 !== sha256)
          fail(503, "Checkpoint publication unavailable");
        if (!(await stub.ownsLock(receiptId, lockId, expectedGeneration)))
          fail(409, "Lock mismatch");
        return true;
      };
      const head = await stub.head();
      if (await acknowledged(head)) return new Response(null);
      const ticket =
        expectedGeneration &&
        (await stub.reserve({
          workspaceId: ws,
          actor,
          receiptId,
          checkpoint: evidence,
          runId,
          lockId,
          expectedGeneration,
          expectedHeadId: head?.id ?? null,
          force: false,
          lineage: null,
          serial: null,
          md5,
          outputsHash: null,
        }));
      if (!ticket) {
        // Another copy can commit between reading the head and reserving.
        // A changed head allows a replay check, never a second write.
        const latest = await stub.head();
        const changed = latest?.id !== head?.id;
        if (changed && (await acknowledged(latest))) return new Response(null);
        await stagePrepared(c.env, ws, runId, receiptId, file, evidence);
        fail(409, changed ? "State head changed" : "Lock mismatch");
      }
      await commitPrepared(c.env, ticket, file, evidence);
      return new Response(null);
    });
  });
}

import { can } from "../identity";
import { getObject, putObject } from "../artifacts";
import { fail, workspace, type Env, type Principal } from "../platform";
import {
  asRow,
  parse,
  inspect,
  digest,
  auxiliaryKey,
  rawKey,
  saveJson,
  type Ticket,
  type StateHead,
} from "./snapshot";
import { sameActor } from "./admission";

// Parsed JSON, request buffers and object encryption all share one isolate.
// Keep endpoint limits below the outer limit, including encoded inline bodies.
const RAW_LIMIT = 8 * 1024 * 1024;
export const INLINE_LIMIT = 12 * 1024 * 1024;

export async function readBounded(req: Request, max = RAW_LIMIT) {
  const length = req.headers.get("content-length");
  if (length !== null && Number(length) > max) fail(413, "State request too large");
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let count = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    count += value.length;
    if (count > max) {
      await reader.cancel();
      fail(413, "State request too large");
    }
    chunks.push(value);
  }
  if (length !== null && Number(length) !== count) fail(422, "Truncated upload");
  const result = new Uint8Array(count);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
export function decode(value: unknown) {
  if (typeof value !== "string") fail(422, "Expected base64");
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    fail(422, "Invalid base64");
  }
  if (decoded.length > RAW_LIMIT) fail(413, "State too large");
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}
export async function jsonUpload(env: Env, ws: string, id: string, bytes: Uint8Array) {
  const key = auxiliaryKey(ws, id);
  try {
    asRow(parse(bytes));
    await putObject(env, env.STATE_BUCKET, key, bytes);
  } catch (error) {
    await saveJson(env, key + ".failed", { failed: true });
    throw error;
  }
}

export async function readRaw(env: Env, item: StateHead) {
  const bytes = await getObject(env, env.STATE_BUCKET, item.key);
  if (!bytes || (await digest(bytes)) !== item.sha256) fail(503, "State integrity check failed");
  return bytes;
}

export async function commit(env: Env, ticket: Ticket, bytes: Uint8Array) {
  const { actor, workspaceId: ws, id, receiptId } = ticket;
  const stub = workspace(env, ws);
  const evidence = await inspect(bytes).catch(async (error) => {
    await stub.cancelUpload(id, actor);
    throw error;
  });
  if (await stub.beginWrite(id, evidence, actor)) {
    await putObject(env, env.STATE_BUCKET, rawKey(ws, id), bytes);
    const authorized = receiptId
      ? await stub.livePhase(actor.id, "apply", receiptId)
      : await can(env, actor, ticket.maintenance || ticket.force ? "admin" : "state:write", ws);
    const result = await stub.finishWrite(id, evidence.sha256, authorized);
    if (result) {
      if (result.failure) fail(409, result.failure);
      return result;
    }
  }
  return replay(env, ws, id, actor, evidence.sha256);
}
export async function replay(env: Env, ws: string, id: string, actor: Principal, sha256: string) {
  const prior = await workspace(env, ws).version(ws, id);
  if (!prior || !sameActor(prior.actor, actor) || prior.sha256 !== sha256 || prior.failure)
    fail(409, "Upload is no longer valid");
  return prior;
}

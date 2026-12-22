import { can } from "../identity";
import { ApiError, fail, workspace, type Env, type Principal } from "../platform";
import { auxiliaryKey, rawKey, saveJson, type Ticket, type Evidence } from "./snapshot";
import { getWorkspace } from "../directory";
import { sameActor } from "./admission";
import { canWriteState } from "./resources";
import { withUpload, type Upload, type Source } from "./stream";

const INLINE_DECODED = 8 * 1024 * 1024;
export const INLINE_LIMIT = 12 * 1024 * 1024;

export async function readBounded(req: Request, max: number) {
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
  if (decoded.length > INLINE_DECODED) fail(413, "State too large");
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}
export async function jsonUpload(
  env: Env,
  ws: string,
  id: string,
  input: Request | { inline: unknown },
) {
  const key = auxiliaryKey(ws, id);
  try {
    const source = input instanceof Request ? input : decode(input.inline);
    await withUpload(env, ws, source, "show", (file) => file.save(key));
  } catch (error) {
    // go-tfe sends this optional view in parallel with the authoritative
    // raw bytes. A failure here would make Terraform suppress unlock even
    // after the raw commit. Keep request limits and report view failures
    // separately on the version.
    if (input instanceof Request && error instanceof ApiError && error.status === 413) throw error;
    const note = key + ".failed";
    await saveJson(env, note, { failed: true })
      .catch(() => workspace(env, ws).deferAuxFailure(note))
      .catch(() => console.warn("Could not record optional state view failure", id));
  }
}

export async function commit(env: Env, ticket: Ticket, source: Source) {
  return withUpload(env, ticket.workspaceId, source, "state", async (file) =>
    commitPrepared(env, ticket, file, await file.evidence()),
  ).catch(async (error) => {
    // Keep retryable network failures pending for go-tfe to repeat the PUT.
    if (ticket.maintenance || error instanceof ApiError)
      await workspace(env, ticket.workspaceId).cancelUpload(ticket.id, ticket.actor);
    throw error;
  });
}

// Rights and the execution mode can change while the bytes arrive.
export async function stillAuthorized(
  env: Env,
  { actor, workspaceId: ws, maintenance, force }: Ticket,
) {
  if ((maintenance || force) && !(await can(env, actor, "admin", ws))) return false;
  // A restore only republishes a version that Terroir already holds.
  if (maintenance) return can(env, actor, "state:write", ws);
  const info = await getWorkspace(env, ws);
  return !!info && canWriteState(env, info, actor);
}

export async function commitPrepared(env: Env, ticket: Ticket, file: Upload, evidence: Evidence) {
  const { actor, workspaceId: ws, id, receiptId } = ticket;
  const stub = workspace(env, ws);
  if (await stub.beginWrite(id, evidence, actor)) {
    await file.save(rawKey(ws, id));
    // Output-only callers should not have to reread a full state per field.
    if (evidence.outputsCount) await file.saveProjection(id);
    const authorized = receiptId
      ? await stub.livePhase(actor.id, "apply", receiptId)
      : await stillAuthorized(env, ticket);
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

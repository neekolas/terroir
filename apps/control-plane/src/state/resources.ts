import { pageMeta } from "@terroir-infra/tfe-protocol";
import { type Env, type Principal, type Row, type Ctx, fail, workspace, json } from "../platform";
import { can, permissions } from "../identity";
import { runResource } from "../runs";
import { getWorkspace, type WorkspaceInfo } from "../directory";
import { audit } from "../events";
import { signedUrl } from "../signed";
import {
  outputKey,
  outputDigest,
  parse,
  outputs,
  type StateHead,
  type Ticket,
  stateWorkspace,
  auxiliaryKey,
} from "./snapshot";
import { project } from "./stream";
import { getObject } from "../artifacts";

export function stateInfo(env: Env, ws: string) {
  return workspace(env, ws).stateInfo();
}
export async function access(
  env: Env,
  ws: string,
  actor: Principal,
  action: "outputs" | "state:read" | "state:write" | "admin",
) {
  const info = await getWorkspace(env, ws);
  if (!info) fail(404, "Workspace not found");
  if (actor.kind === "executor" && action !== "outputs")
    fail(403, "Only shared outputs are available");
  if (!(await can(env, actor, action, ws))) fail(403, "Permission denied");
  if (action === "admin" && info.bootstrap && !actor.owner)
    fail(403, "Organization owner required");
  return info;
}

// Remote runs trust the state they start from, so only runs and organization
// admins may write it. With local execution every apply saves state through
// this API, and whoever saves it must also be allowed to apply.
export async function canWriteState(env: Env, info: WorkspaceInfo, actor: Principal) {
  const allowed = await permissions(env, actor, info.id);
  if (!allowed.has("state:write")) return false;
  if (info.executionMode === "local" && allowed.has("apply")) return true;
  return can(env, actor, "admin");
}
export async function writeAccess(env: Env, ws: string, actor: Principal) {
  const info = await access(env, ws, actor, "state:write");
  if (await canWriteState(env, info, actor)) return;
  fail(
    403,
    info.executionMode === "local"
      ? "Saving state from local execution also requires permission to apply runs"
      : "Only an organization admin can write state directly in a workspace with remote execution. Use a run instead",
  );
}

export async function findVersion(
  env: Env,
  id: string,
  principal: Principal,
  action: "outputs" | "state:read" | "admin",
  staged = false,
) {
  const ws = stateWorkspace(id);
  await access(env, ws, principal, staged ? "admin" : action);
  const stub = workspace(env, ws);
  const version = await stub.version(ws, id);
  if (!version || !!version.failure !== staged) fail(404, "State version not found");
  // Sharing applies only to the current outputs. A consumer must not get an
  // archive of secrets that predate their grant.
  if (
    action === "outputs" &&
    version.id !== (await stub.head())?.id &&
    !(await can(env, principal, "state:read", ws))
  )
    fail(403, "Historical state permission required");
  return version;
}

export async function outputRows(env: Env, version: StateHead, actor: Principal, detail?: number) {
  const ws = version.workspaceId;
  const bytes = version.outputsCount
    ? await getObject(env, env.STATE_BUCKET, outputKey(ws, version.id))
    : null;
  const state = !version.outputsCount
    ? { outputs: {} }
    : bytes
      ? parse(bytes)
      : (await project(env, version, "state")).outputState();
  if (version.outputsHash && (await outputDigest(state)) !== version.outputsHash)
    fail(503, "Output integrity check failed");
  const raw = outputs(state);
  if (detail !== undefined && !raw[detail]) fail(404, "Output not found");
  if (detail !== undefined && raw[detail].sensitive) {
    if (actor.kind === "ci") fail(403, "Sensitive output unavailable");
    await audit(env, actor, "state.sensitive-output", version.id, { workspaceId: ws });
  }
  await access(env, ws, actor, "outputs");
  if (
    (await workspace(env, ws).head())?.id !== version.id &&
    !(await can(env, actor, "state:read", ws))
  )
    fail(403, "Historical state permission required");
  return raw.map(({ name, type, value, sensitive }, index) => ({
    type: "state-version-outputs",
    id: `wsout-${version.id}-${index}`,
    attributes: {
      name,
      type: Array.isArray(type) ? type[0] : type,
      "detailed-type": type,
      sensitive,
      value: sensitive && detail !== index ? null : value,
    },
  }));
}
export async function currentOutputs(env: Env, id: string, principal: Principal) {
  await access(env, id, principal, "outputs");
  const head = await workspace(env, id).head();
  return head ? outputRows(env, head, principal) : [];
}

// go-tfe uses a distinct resource type for ?include=outputs on workspaces.
// Its ID still resolves to the state-version-output detail for secret reads.
export async function workspaceOutputs(env: Env, id: string, principal: Principal): Promise<Row[]> {
  const rows = await currentOutputs(env, id, principal);
  return rows.map(({ id, attributes: { name, type, sensitive, value } }) => ({
    id,
    type: "workspace-outputs",
    attributes: { name, "output-type": type, sensitive, value },
  }));
}

export async function pendingResource(env: Env, ticket: Ticket, principal: Principal) {
  const { id, serial, lineage } = ticket;
  const path = "/state-versions/" + id;
  const ttl = Math.min(900, Math.floor((ticket.expires - Date.now()) / 1000));
  if (ttl < 1) fail(409, "Upload expired");
  return {
    type: "state-versions",
    id,
    attributes: {
      serial,
      lineage,
      status: "pending",
      "resources-processed": false,
      "hosted-state-upload-url": await signedUrl(env, "PUT", path + "/upload", principal, ttl),
      "hosted-json-state-upload-url": await signedUrl(
        env,
        "PUT",
        path + "/json-upload",
        principal,
        ttl,
      ),
    },
  };
}
function downloadUrl(env: Env, version: StateHead) {
  return (
    env.APP_ORIGIN +
    "/api/v2/" +
    (version.failure ? "staged-states" : "state-versions") +
    "/" +
    version.id +
    "/download"
  );
}
export function resource(env: Env, v: StateHead, markerPending = false) {
  return {
    type: v.failure ? "staged-states" : "state-versions",
    id: v.id,
    attributes: {
      "diagnostic-only": v.diagnosticOnly,
      serial: v.diagnosticOnly ? null : v.serial,
      lineage: v.diagnosticOnly ? null : v.lineage,
      md5: v.md5,
      sha256: v.sha256,
      size: v.size,
      status: v.failure ? "discarded" : "finalized",
      "state-version": v.diagnosticOnly ? null : 4,
      "resources-processed": !v.failure,
      "resource-count": v.diagnosticOnly ? null : v.resourceCount,
      "outputs-count": v.diagnosticOnly ? null : v.outputsCount,
      "created-at": v.createdAt,
      "terraform-version": v.diagnosticOnly ? null : v.terraformVersion,
      "kek-id": "v1",
      "marker-pending": markerPending,
      "failure-reason": v.failure,
      "receipt-id": v.receiptId,
      "hosted-state-download-url": downloadUrl(env, v),
    },
    relationships: {
      workspace: { data: { type: "workspaces", id: v.workspaceId } },
      run: { data: v.runId ? { type: "runs", id: v.runId } : null },
      "created-by": { data: v.actor.kind === "user" ? { type: "users", id: v.actor.id } : null },
    },
  };
}
export async function stateVersionResource(
  env: Env,
  id: string,
  principal: Principal,
): Promise<Row> {
  return resource(env, await findVersion(env, id, principal, "state:read"));
}
async function auxiliaryStatus(env: Env, v: StateHead) {
  const key = auxiliaryKey(v.workspaceId, v.id);
  if (await env.STATE_BUCKET.head(key)) return "available";
  const note = key + ".failed";
  if (
    (await env.STATE_BUCKET.head(note)) ||
    (await workspace(env, v.workspaceId).auxFailurePending(note))
  )
    return "failed";
  return "missing";
}
export async function versionResponse(c: Ctx, v: StateHead, status = 200) {
  const info = await stateInfo(c.env, v.workspaceId);
  const data = resource(c.env, v, info.head?.id === v.id && info.markerPending);
  const auxStatus = await auxiliaryStatus(c.env, v).catch(() => "unavailable");
  Object.assign(data.attributes, {
    "is-current": info.head?.id === v.id,
    "json-state-status": auxStatus,
    "hosted-json-state-download-url":
      auxStatus === "available" ? downloadUrl(c.env, v) + "-json" : undefined,
  });
  const included: Row[] = [];
  const includes = (c.req.queries("include") ?? []).flatMap((i) => i.split(","));
  if (includes.includes("outputs")) {
    await findVersion(c.env, v.id, c.var.principal, "outputs");
    const rows = await outputRows(c.env, v, c.var.principal);
    Object.assign(data.relationships, {
      outputs: { data: rows.map(({ id, type }) => ({ id, type })) },
    });
    included.push(...rows);
  }
  if (includes.includes("run") && v.runId)
    included.push(await runResource(c.env, v.runId, c.var.principal));
  if (includes.includes("created_by") && v.actor.kind === "user")
    included.push({ type: "users", id: v.actor.id, attributes: { username: v.actor.name } });
  return json(data, status, { included });
}
export function pagination(page: number, size: number, total: number) {
  return { meta: pageMeta(page, size, total) };
}

export function outputPage(c: Ctx, rows: Row[]) {
  const page = Number(c.req.query("page[number]") ?? 1);
  const requested = c.req.query("page[size]");
  const size = requested === undefined ? Math.max(1, rows.length) : Number(requested);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isInteger(size) ||
    size < 1 ||
    (requested !== undefined && size > 100)
  )
    fail(422, "Invalid pagination");
  const start = (page - 1) * size;
  return json(rows.slice(start, start + size), 200, pagination(page, size, rows.length));
}

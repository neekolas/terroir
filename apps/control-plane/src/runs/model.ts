import { nextRun, terminal, type RunEvent, type RunState } from "@terroir/domain";
export { waiting, terminal } from "@terroir/domain";
import { triggerAuthorization } from "../automation/lifecycle";
import type { Versioned } from "../records";
import type { Phase, PhaseOptions, PhaseResult } from "@terroir/runner-port";
import { fail, id, run, workspace, type Env, type Principal, type Row } from "../platform";
import { getObject, putObject } from "../artifacts";
import { getWorkspace } from "../directory";
import { can, canContinue } from "../identity";

export interface Configuration {
  id: string;
  workspaceId: string;
  createdAt: string;
  autoQueue: boolean;
  creator: string;
  speculative: boolean;
  provisional: boolean;
  configKey: string;
  digest?: string;
  uploadedAt?: string;
}

export interface Pins {
  generation: number;
  variables: string;
  gateway: string;
  head: { id: string; serial: number; lineage: string } | null;
}

export interface Receipt {
  id: string;
  started?: number;
  grantedAt?: number;
  dispatched?: boolean;
  sent?: boolean;
  dispatchedAt?: number;
  timeoutMinutes?: number;
  timedOut?: boolean;
  result?: PhaseResult;
  expiresAt?: number;
  finishedAt?: string;
}

export interface RunRecord extends RunState {
  id: string;
  workspaceId: string;
  config: Configuration;
  createdAt: string;
  creator: Principal;
  admissionGeneration: number;
  pendingPlanEvent?: true;
  decisions?: {
    actor: Principal;
    action: "confirmed" | "cancel" | "force-cancel" | "discard";
    reason?: string;
    published?: boolean;
  }[];
  confirmedBy?: Principal;
  automation?: "drift" | "scheduled" | "trigger";
  triggerRevision?: number;
  bootstrap: boolean;
  message: string;
  options: PhaseOptions;
  workingDirectory: string;
  terraformVersion: string;
  sealedVariables?: string;
  pins?: Pins;
  timestamps: Record<string, string>;
  plan: Receipt;
  apply: Receipt;
  approvalDays?: number;
  error?: string;
  stateChanged?: boolean;
  published?: boolean;
  expired?: boolean;
}

export function phaseDone(r: RunRecord, phase: Phase) {
  return terminal(r) || !!r[phase].finishedAt;
}

// A renewed CI token has a new token ID, but the same verified job subject.
// Other principals qualify independently through the workspace permissions.
export function acceptsCaller(r: RunRecord, p: Principal) {
  return p.kind !== "ci" || (r.creator.kind === "ci" && p.id === r.creator.id);
}

// A job may end while a plan waits for a person. Its short-lived bearer can
// expire, but its rule revision, project and authorized scope must still match.
export async function ciAdmissionCurrent(env: Env, r: RunRecord) {
  return (
    r.creator.kind !== "ci" ||
    canContinue(env, r.creator, r.planOnly ? "plan" : "queue", r.workspaceId)
  );
}

export function tryTransition(r: RunRecord, event: RunEvent) {
  const next = nextRun(r, event);
  if (!next) return false;
  if (r.status !== next.status)
    r.timestamps[next.status.replaceAll("_", "-") + "-at"] = new Date().toISOString();
  Object.assign(r, next);
  return true;
}
export function transition(r: RunRecord, event: RunEvent) {
  if (!tryTransition(r, event)) throw new Error("Invalid run transition: " + event.type);
}

export async function sha256(bytes: Uint8Array<ArrayBuffer> | string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
  );
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function getRunWorkspace(env: Env, runId: string) {
  if (!/^run-[a-zA-Z0-9]{16,64}$/.test(runId)) return null;
  return (await run(env, runId).snapshot())?.workspaceId ?? null;
}
export async function getRun(env: Env, runId: string) {
  if (!/^run-[a-zA-Z0-9]{16,64}$/.test(runId)) fail(404, "Run not found");
  return (await run(env, runId).snapshot()) ?? fail(404, "Run not found");
}

export async function authorizeExecutor(env: Env, token: string) {
  const parts = /^tfc_exec_(ws-[a-zA-Z0-9-]+)\.(run-[a-zA-Z0-9]{16,64})\.[a-f0-9]{64}$/.exec(token);
  if (!parts) return null;
  const [, workspaceId, runId] = parts;
  const grant = await workspace(env, workspaceId).executor(runId, await sha256(token));
  if (!grant) return null;
  const pins = (await activeRun(env, workspaceId, runId, grant.phase, grant.receiptId))?.pins;
  if (!pins) return null;
  return {
    workspaceId,
    runId,
    phase: grant.phase,
    receiptId: grant.receiptId,
    gatewayRevision: pins.gateway,
  };
}

export async function triggerApprovalCurrent(env: Env, r: RunRecord) {
  if (r.automation !== "trigger" || !r.autoApply) return true;
  if (r.triggerRevision === undefined) return false;
  return !!(await env.DB.withSession("first-primary")
    .prepare(triggerAuthorization)
    .bind(r.workspaceId, r.triggerRevision)
    .first());
}

export async function livePhase(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: Phase,
  receiptId: string,
): Promise<boolean> {
  // The runner calls this after cold start and immediately before Terraform.
  // Never prevent a running apply from reporting its checkpoints on a move.
  const r = await activeRun(env, workspaceId, runId, phase, receiptId);
  return (
    !!r &&
    (await ciAdmissionCurrent(env, r)) &&
    (phase !== "apply" || (await triggerApprovalCurrent(env, r)))
  );
}

async function activeRun(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: Phase,
  receiptId: string,
): Promise<RunRecord | null> {
  const r = await run(env, runId).snapshot();
  return r?.pins &&
    r.workspaceId === workspaceId &&
    r.phase === phase &&
    !r.stop &&
    !phaseDone(r, phase) &&
    r[phase].id === receiptId &&
    !!r[phase].dispatched &&
    !r[phase].result &&
    (await workspace(env, workspaceId).livePhase(runId, phase, receiptId))
    ? r
    : null;
}

export async function recordExpiry(env: Env, runId: string, receiptId: string, expiresAt: number) {
  return run(env, runId).recordExpiry(receiptId, expiresAt);
}

// Paginate immutable references separately from live records. A concurrent append
// may leave an orphan segment but cannot publish an incomplete page.
type Collection = "runs" | "configurations";
interface Page {
  ids: string[];
  older?: string;
  total: number;
}
export async function indexReference(env: Env, ws: string, collection: Collection, ref: string) {
  const store = workspace(env, ws);
  const key = "index:" + collection;
  for (let attempt = 0; attempt < 12; attempt++) {
    const old = await read<Page>(store, key);
    const page = old.value ?? { ids: [], total: 0 };
    if (page.ids.includes(ref)) return;
    if (page.ids.length >= 200) {
      const older = "history/" + ws + "/" + collection + "/" + id("page");
      await putObject(
        env,
        env.ARTIFACTS_BUCKET,
        older,
        new TextEncoder().encode(JSON.stringify(page)),
      );
      page.older = older;
      page.ids = [];
    }
    page.ids.unshift(ref);
    page.total++;
    if (await store.compareAndSet(key, old.version, page)) return;
  }
  fail(503, "Concurrent workspace changes. Retry the request.");
}
export async function references(
  env: Env,
  ws: string,
  collection: Collection,
  offset: number,
  limit: number,
) {
  let page = (await read<Page>(workspace(env, ws), "index:" + collection)).value;
  const total = page?.total ?? 0;
  const ids: string[] = [];
  while (page && ids.length < limit && offset < page.total) {
    ids.push(...page.ids.slice(offset, offset + limit - ids.length));
    offset = Math.max(0, offset - page.ids.length);
    if (!page.older || ids.length === limit) break;
    const bytes = await getObject(env, env.ARTIFACTS_BUCKET, page.older);
    if (!bytes) fail(503, "History page unavailable");
    page = JSON.parse(new TextDecoder().decode(bytes)) as Page;
  }
  return { ids, total };
}
export async function latestRunId(env: Env, ws: string): Promise<string | null> {
  return (await references(env, ws, "runs", 0, 1)).ids[0] ?? null;
}

export { configuration } from "./configuration-store";

export function bool(attrs: Row, key: string, fallback = false) {
  const value = attrs[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(422, "Invalid " + key);
  return value;
}
export async function remoteWorkspace(env: Env, ws: string) {
  const info = await getWorkspace(env, ws);
  if (!info) fail(404, "Workspace not found");
  if (info.executionMode !== "remote") fail(422, "Workspace does not use remote execution");
  return info;
}
export async function authorize(
  env: Env,
  actor: Principal,
  permission: Parameters<typeof can>[2],
  ws: string,
) {
  if (!(await can(env, actor, permission, ws))) fail(403, "Permission denied");
}

export async function read<T>(
  store: ReturnType<typeof workspace>,
  key: string,
): Promise<Versioned<T>> {
  return store.readRecord(key);
}

import type { Versioned } from "../records";
import type { Phase, PhaseOptions, PhaseResult } from "@terroir/runner-port";
import { fail, id, run, workspace, type Env, type Principal, type Row } from "../platform";
import { getObject, putObject } from "../artifacts";
import { getWorkspace } from "../directory";
import { can } from "../identity";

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

export type Status =
  | "pending"
  | "planning"
  | "planned"
  | "planned_and_saved"
  | "planned_and_finished"
  | "confirmed"
  | "applying"
  | "applied"
  | "errored"
  | "canceled"
  | "force_canceled"
  | "discarded";

export interface Receipt {
  id: string;
  started?: number;
  grantedAt?: number;
  dispatched?: boolean;
  sent?: boolean;
  detached?: boolean;
  result?: PhaseResult;
  expiresAt?: number;
  finishedAt?: string;
}

export interface RunRecord {
  id: string;
  workspaceId: string;
  config: Configuration;
  createdAt: string;
  creator: Principal;
  admissionGeneration: number;
  decisions?: {
    actor: Principal;
    action: "confirmed" | "cancel" | "force-cancel" | "discard";
    reason?: string;
    published?: boolean;
  }[];
  confirmedBy?: Principal;
  automation?: "drift" | "scheduled" | "trigger";
  bootstrap: boolean;
  message: string;
  planOnly: boolean;
  savePlan: boolean;
  autoApply: boolean;
  options: PhaseOptions;
  workingDirectory: string;
  terraformVersion: string;
  sealedVariables?: string;
  pins?: Pins;
  status: Status;
  timestamps: Record<string, string>;
  phase: Phase;
  plan: Receipt;
  apply: Receipt;
  decisionDeadline?: number;
  stop?: "canceled" | "force_canceled" | "discarded" | "errored";
  error?: string;
  recovery?: {
    receiptId: string;
    headId: string | null;
    stopped: boolean;
    retryId?: string;
    expiresAt?: number;
  };
  stateChanged?: boolean;
  published?: boolean;
  expired?: boolean;
}

export function waiting(r: RunRecord) {
  return r.status === "planned" || r.status === "planned_and_saved";
}
export function terminal(r: RunRecord) {
  return [
    "planned_and_finished",
    "applied",
    "errored",
    "discarded",
    "canceled",
    "force_canceled",
  ].includes(r.status);
}
export function phaseDone(r: RunRecord, phase: Phase) {
  return terminal(r) || !!r[phase].finishedAt;
}
export function transition(r: RunRecord, status: Status) {
  r.status = status;
  r.timestamps[status.replaceAll("_", "-") + "-at"] = new Date().toISOString();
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
  const pins = await activePins(env, workspaceId, runId, grant.phase, grant.receiptId);
  if (!pins) return null;
  return {
    workspaceId,
    runId,
    phase: grant.phase,
    receiptId: grant.receiptId,
    gatewayRevision: pins.gateway,
  };
}

export async function livePhase(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: Phase,
  receiptId: string,
): Promise<boolean> {
  return !!(await activePins(env, workspaceId, runId, phase, receiptId));
}

async function activePins(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: Phase,
  receiptId: string,
): Promise<Pins | null> {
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
    ? r.pins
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

export async function configuration(env: Env, cvId: string): Promise<Configuration> {
  const parts = /^cv-[a-zA-Z0-9]{16,32}-(ws-[A-Za-z0-9-]+)$/.exec(cvId);
  if (!parts) fail(404, "Configuration not found");
  const { value } = await read<Configuration>(workspace(env, parts[1]), cvId);
  if (!value || value.workspaceId !== parts[1] || value.id !== cvId)
    fail(404, "Configuration not found");
  return value;
}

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

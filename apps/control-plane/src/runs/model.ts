import {
  nextRun,
  terminal,
  type DispatchState,
  type RunEvent,
  type RunState,
} from "@terroir-infra/domain";
export { waiting, terminal } from "@terroir-infra/domain";
import {
  scheduleAuthorization,
  surrenderApproval,
  triggerAuthorization,
} from "../automation/lifecycle";
import type { Versioned } from "../records";
import type { Phase, PhaseOptions, PhaseResult } from "@terroir-infra/runner-port";
import { fail, run, workspace, type Env, type Principal, type Row } from "../platform";
import { getWorkspace } from "../directory";
import { can, canContinue } from "../identity";

export interface Configuration {
  id: string;
  ordinal: number;
  workspaceId: string;
  createdAt: string;
  autoQueue: boolean;
  creator: string;
  speculative: boolean;
  provisional: boolean;
  configKey: string;
  digest?: string;
  uploadedAt?: string;
  upgradeId?: string;
}

export interface Pins {
  generation: number;
  variables: string;
  gateway: string;
  head: { id: string; serial: number; lineage: string } | null;
}

export interface Receipt {
  id: string;
  dispatch: DispatchState;
  timeoutMinutes: number;
  timedOut?: boolean;
  managementReady?: boolean;
  result?: PhaseResult;
  expiresAt?: number;
  finishedAt?: string;
}

export interface RunRecord extends RunState {
  id: string;
  workspaceId: string;
  // The project that queued the run. Runs from earlier releases lack it.
  projectId?: string;
  config: Configuration;
  createdAt: string;
  creator: Principal;
  admissionGeneration: number;
  pendingCreateEvent?: true;
  pendingPlanEvent?: true;
  decisions?: {
    actor: Principal;
    action: "confirmed" | "cancel" | "force-cancel" | "discard";
    reason?: string;
    published?: boolean;
  }[];
  confirmedBy?: Principal;
  // Only an explicit owner approval can grant this scope.
  manageTokens?: boolean;
  automation?: "drift" | "scheduled" | "trigger";
  triggerRevision?: number;
  bootstrap: boolean;
  installation?: "run" | "verify";
  // Only set by the authenticated owner route after pinning the archive.
  // A later run using the same applied configuration has no upgrade authority.
  upgradeId?: string;
  message: string;
  options: PhaseOptions;
  workingDirectory: string;
  terraformVersion: string;
  sealedVariables?: string;
  pins?: Pins;
  timestamps: Record<string, string>;
  plan: Receipt;
  apply: Receipt;
  approvalDays: number;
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
export function creatorCurrent(env: Env, r: RunRecord) {
  return canContinue(env, r.creator, r.planOnly ? "plan" : "queue", r.workspaceId);
}
export async function ciAdmissionCurrent(env: Env, r: RunRecord) {
  return r.creator.kind !== "ci" || creatorCurrent(env, r);
}

// A run belongs to the project where it was queued. After a move it could
// receive inputs that nobody approved for its configuration.
export async function movedAway(env: Env, r: RunRecord) {
  if (r.projectId === undefined) return false;
  const project = await env.DB.withSession("first-primary")
    .prepare("SELECT project_id FROM workspaces WHERE id=?")
    .bind(r.workspaceId)
    .first<string>("project_id");
  return !!project && project !== r.projectId;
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

// The name in an unverified token selects an actor, and addressing an actor
// creates its storage. Confirm the workspace once per isolate. An outage of the
// directory must not stop a running apply from saving its state.
const known = new Set<string>();
async function workspaceExists(env: Env, workspaceId: string) {
  if (known.has(workspaceId)) return true;
  try {
    const row = await env.DB.withSession("first-primary")
      .prepare("SELECT 1 FROM workspaces WHERE id=?")
      .bind(workspaceId)
      .first();
    if (row) known.add(workspaceId);
    return !!row;
  } catch {
    return true;
  }
}

export async function authorizeExecutor(env: Env, token: string) {
  const parts = /^tfc_exec_(ws-[a-zA-Z0-9-]+)\.(run-[a-zA-Z0-9]{16,64})\.[a-f0-9]{64}$/.exec(token);
  if (!parts) return null;
  const [, workspaceId, runId] = parts;
  if (!(await workspaceExists(env, workspaceId))) return null;
  const grant = await workspace(env, workspaceId).executor(runId, await sha256(token));
  if (!grant) return null;
  const active = await activeRun(env, workspaceId, runId, grant.phase, grant.receiptId);
  if (!active?.pins) return null;
  return {
    workspaceId,
    runId,
    phase: grant.phase,
    receiptId: grant.receiptId,
    gatewayRevision: active.pins.gateway,
  };
}

export async function systemRunId(
  ws: string,
  kind: NonNullable<RunRecord["automation"]>,
  key: string,
) {
  return "run-" + (await sha256(JSON.stringify([ws, kind, key])));
}

// Targets, a refresh-only or destroy plan and run variables can all leave out
// changes that the same configuration makes in an ordinary run.
export function coversConfiguration({ options, sealedVariables }: RunRecord) {
  return (
    !options.targetAddrs?.length &&
    !options.refreshOnly &&
    !options.isDestroy &&
    sealedVariables === undefined
  );
}

export async function automationApprovalCurrent(env: Env, r: RunRecord) {
  if (!r.autoApply) return true;
  if (r.automation) {
    // Unattended runs repeat an approved configuration. After a partial apply
    // nobody has approved the rest of it, so the next plan waits for a person.
    const { applied } = await workspace(env, r.workspaceId).configurationHeads();
    if (applied?.id !== r.config.id || !applied.complete) return false;
  }
  if (r.automation === "scheduled") {
    const slot = await env.DB.withSession("first-primary")
      .prepare(scheduleAuthorization)
      .bind(r.workspaceId, r.id)
      .first<string>("pending_slot");
    return !!slot && r.id === (await systemRunId(r.workspaceId, r.automation, slot));
  }
  if (r.automation !== "trigger") return true;
  if (r.triggerRevision === undefined) return false;
  return !!(await env.DB.withSession("first-primary")
    .prepare(triggerAuthorization)
    .bind(r.workspaceId, r.triggerRevision)
    .first());
}

// Call before saving the run without its approval. A replay repeats both steps.
export async function surrenderAutomaticApproval(env: Env, r: RunRecord) {
  if (!r.autoApply || r.automation !== "scheduled") return;
  const db = env.DB.withSession("first-primary");
  const slot = await db
    .prepare("SELECT pending_slot FROM schedules WHERE workspace_id=?")
    .bind(r.workspaceId)
    .first<string>("pending_slot");
  if (slot && r.id === (await systemRunId(r.workspaceId, r.automation, slot)))
    await db.prepare(surrenderApproval).bind(r.id, r.workspaceId, slot).run();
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
    // A plan runs on its creator's authority. An apply runs on its approver's,
    // which preflightApply checks, plus the rule of the CI job that queued it.
    (await (phase === "plan" && !r.automation
      ? creatorCurrent(env, r)
      : ciAdmissionCurrent(env, r))) &&
    (phase !== "apply" || !r.bootstrap || (await ownerApproval(env, r))) &&
    (phase !== "apply" || (await automationApprovalCurrent(env, r)))
  );
}

async function ownerApproval(env: Env, r: RunRecord) {
  const owner = r.confirmedBy;
  return (
    owner?.kind === "user" &&
    owner.owner &&
    (await canContinue(env, owner, "owner", r.workspaceId)) &&
    (!r.manageTokens || (await canContinue(env, owner, "tokens", r.workspaceId)))
  );
}

// The owner authorizes this one apply. It can edit the rule that queued it
// without losing its own provider credentials. The original CI bearer and
// all new dispatches still require the current rule.
export async function managementActive(
  env: Env,
  workspaceId: string,
  runId: string,
  phase: Phase,
  receiptId: string,
  manageTokens: boolean,
) {
  if (phase === "plan")
    return !manageTokens && livePhase(env, workspaceId, runId, phase, receiptId);
  if (phase !== "apply") return false;
  const r = await activeRun(env, workspaceId, runId, phase, receiptId);
  return (
    r?.bootstrap === true &&
    r.apply.managementReady === true &&
    !!r.manageTokens === manageTokens &&
    ownerApproval(env, r)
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
    (r[phase].dispatch.stage === "bound" || r[phase].dispatch.stage === "sent") &&
    !r[phase].result &&
    (await workspace(env, workspaceId).livePhase(runId, phase, receiptId)) &&
    // A plan loses access with the move. An apply must still save its state.
    (phase === "apply" || !(await movedAway(env, r)))
    ? r
    : null;
}

export async function recordExpiry(env: Env, runId: string, receiptId: string, expiresAt: number) {
  return run(env, runId).recordExpiry(receiptId, expiresAt);
}

export { indexReference, latestRunId, references } from "./references";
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

import { canForceCancel, forceCancelAvailableAt } from "@terroir-infra/domain";
import type { Phase } from "@terroir-infra/runner-port";
import { workspaceResource } from "../directory";
import { organization } from "../directory/resources";
import { permissions } from "../identity";
import type { Admission } from "../identity/credentials";
import { workspace, fail, json, type Ctx, type Env, type Principal, type Row } from "../platform";
import { signedUrl } from "../signed";
import { configurationResource } from "./configuration";
import {
  acceptsCaller,
  authorize,
  ciAdmissionCurrent,
  getRun,
  terminal,
  waiting,
  type RunRecord,
} from "./model";

const ref = (type: string, id: string) => ({ type, id });
// An agent acts for a person. Stock clients only ever see that person.
const personal = (p?: Principal) => p?.kind === "user" || p?.kind === "agent";
const userRef = (p?: Principal) => (p && personal(p) ? ref("users", p.id) : null);
const who = ({ name, kind, agent }: Principal) => ({
  name,
  agent: kind === "agent" ? agent : undefined,
});
function history(r: RunRecord) {
  const { claims } = (r.creator as Partial<{ admission: Admission }>).admission ?? {};
  return {
    "started-by": who(r.creator),
    "run-variables": r.sealedVariables ? true : undefined,
    decisions: (r.decisions ?? []).map(({ actor, action, reason }) => ({
      action,
      by: who(actor),
      comment: reason,
    })),
    github: claims && {
      repository: claims.repository,
      commit: claims.sha,
      ref: claims.ref,
      workflow: claims.workflow_ref,
      run: claims.run_id,
    },
  };
}
export const phaseId = (r: RunRecord, phase: Phase) =>
  (phase === "plan" ? "plan-" : "apply-") + r.id.slice(4);
export function toRunId(phase: Phase, identifier: string) {
  if (!identifier.startsWith(phase + "-")) fail(404, "Unknown phase");
  return "run-" + identifier.slice(phase.length + 1);
}

export async function resource(
  env: Env,
  r: RunRecord,
  p: Principal,
  allowed?: Awaited<ReturnType<typeof permissions>>,
) {
  const rights = allowed ?? (await permissions(env, p, r.workspaceId));
  if (!rights.has("runs:read")) fail(403, "Cannot read run");
  const ownsAction = acceptsCaller(r, p);
  const canApprove =
    ownsAction &&
    rights.has(r.bootstrap ? "owner" : "apply") &&
    (!r.bootstrap || p.kind === "user");
  const canCancel = ownsAction && rights.has(r.planOnly ? "plan" : "queue");
  const pending = waiting(r) && !r.stop && Date.now() < (r.decisionDeadline ?? 0);
  // A manual handoff outlives the job token, but never a revoked trust rule.
  // Keep discard available to a human even if approval can no longer succeed.
  const current =
    pending &&
    r.pins?.generation === (await workspace(env, r.workspaceId).generation()) &&
    (await ciAdmissionCurrent(env, r));
  const recovery =
    r.recovery && !r.recovery.retryId ? await workspace(env, r.workspaceId).recovery() : null;
  const cancelable = !terminal(r) && !r.stop && !r[r.phase].result;
  const force = !r[r.phase].result && canForceCancel(r, Date.now());
  const forceAt = forceCancelAvailableAt(r);
  return {
    ...ref("runs", r.id),
    attributes: {
      "auto-apply": r.autoApply,
      "allow-empty-apply": r.options.allowEmptyApply,
      "approval-required-comment": env.REQUIRE_APPROVAL_COMMENT === "true",
      "decision-deadline": pending ? new Date(r.decisionDeadline!).toISOString() : undefined,
      "drifted-resource-count": r.plan.result?.driftedResourceCount ?? 0,
      "drifted-resources":
        rights.has("plans:read") && p.kind !== "ci" ? r.plan.result?.driftedResources : undefined,
      "created-at": r.createdAt,
      "has-changes": !!r.plan.result?.hasChanges,
      "logs-incomplete": !!(r.plan.result?.logsIncomplete || r.apply.result?.logsIncomplete),
      "is-destroy": r.options.isDestroy,
      message: r.message,
      "minimal-refresh": r.options.minimalRefresh,
      "plan-only": r.planOnly,
      refresh: r.options.refresh,
      "refresh-only": r.options.refreshOnly,
      "save-plan": r.savePlan,
      "target-addrs": r.options.targetAddrs,
      "replace-addrs": r.options.replaceAddrs,
      "terraform-version": r.terraformVersion,
      source: "tfe-api",
      status: r.status,
      "canceled-at":
        r.cancelRequestedAt === undefined ? null : new Date(r.cancelRequestedAt).toISOString(),
      "force-cancel-available-at": forceAt === undefined ? null : new Date(forceAt).toISOString(),
      "cancellation-kind":
        r.status === "canceled" || r.status === "force_canceled" ? r.status : undefined,
      "status-timestamps": r.timestamps,
      "trigger-reason": r.automation ?? "manual",
      "manage-tokens": r.manageTokens,
      error: r.error,
      recovery:
        recovery?.receiptId === r.recovery?.receiptId && recovery
          ? { ...r.recovery, ...recovery }
          : r.recovery
            ? { ...r.recovery, reconciled: !r.recovery.retryId }
            : null,
      // Not part of the public API.
      ...((p.kind === "agent" || (p.kind === "user" && !p.tokenId)) && history(r)),
      permissions: {
        "can-apply":
          canApprove && r.installation !== "verify" && !(p.kind === "agent" && r.options.isDestroy),
        "can-delegate-token-management":
          r.bootstrap && !r.installation && canApprove && rights.has("tokens"),
        "can-recover":
          rights.has(r.bootstrap ? "owner" : "admin") && (!r.bootstrap || p.kind === "user"),
        "can-cancel": canCancel,
        "can-discard": canApprove,
        "can-force-cancel": rights.has("admin"),
        "can-force-execute": false,
      },
      actions: {
        "is-cancelable": cancelable,
        "is-force-cancelable": force,
        "is-discardable": pending,
        "is-confirmable": current && r.installation !== "verify",
      },
    },
    relationships: {
      workspace: { data: ref("workspaces", r.workspaceId) },
      "configuration-version": { data: ref("configuration-versions", r.config.id) },
      plan: { data: ref("plans", phaseId(r, "plan")) },
      apply: { data: r.planOnly ? null : ref("applies", phaseId(r, "apply")) },
      "created-by": { data: userRef(r.creator) },
      "confirmed-by": { data: userRef(r.confirmedBy) },
      "policy-checks": { data: [] },
      "task-stages": { data: [] },
      "run-events": { data: [] },
    },
  };
}
export async function runResource(env: Env, id: string, p: Principal): Promise<Row> {
  return resource(env, await getRun(env, id), p);
}

export async function phaseData(env: Env, r: RunRecord, p: Principal, phase: Phase) {
  const receipt = r[phase];
  const result = receipt.result;
  const started = "startedAt" in receipt.dispatch ? receipt.dispatch.startedAt : undefined;
  const status = receipt.finishedAt
    ? "finished"
    : terminal(r)
      ? r.status === "errored"
        ? "errored"
        : "canceled"
      : started !== undefined
        ? "running"
        : "pending";
  const minutes =
    phase === "apply" && !terminal(r) && !receipt.finishedAt
      ? Math.max(180, receipt.timeoutMinutes + 60)
      : 180;
  const log =
    p.kind !== "ci" && p.kind !== "agent" && !r.expired
      ? await signedUrl(env, "GET", "/logs/" + r.id + "/" + phase, p, minutes * 60)
      : undefined;
  return {
    ...ref(phase === "plan" ? "plans" : "applies", phaseId(r, phase)),
    attributes: {
      status,
      "has-changes": !!result?.hasChanges,
      "log-read-url": log,
      "plan-sha256":
        r.upgradeId && p.kind === "user" && p.owner && phase === "plan"
          ? result?.savedPlan?.planDigest
          : undefined,
      "logs-incomplete": !!result?.logsIncomplete,
      "timing-ms": result?.timing,
      "resource-additions": result?.resourceAdditions ?? 0,
      "resource-changes": result?.resourceChanges ?? 0,
      "resource-destructions": result?.resourceDestructions ?? 0,
      "resource-replacements": result?.resourceReplacements ?? 0,
      "resource-imports": result?.resourceImports ?? 0,
      "status-timestamps": {
        "started-at": started === undefined ? undefined : new Date(started).toISOString(),
        "finished-at": receipt.finishedAt,
      },
    },
  };
}
export async function phaseResource(
  env: Env,
  id: string,
  p: Principal,
  phase: Phase,
): Promise<Row> {
  const r = await getRun(env, id);
  await authorize(env, p, "runs:read", r.workspaceId);
  return phaseData(env, r, p, phase);
}

// Terraform 1.17 cloud_run.go treats only "canceled" as a failed
// cancellation. Filter and render the same status. Keep the precise outcome
// in cancellation-kind.
export function clientStatus(c: Ctx, r: RunRecord) {
  return r.status === "force_canceled" &&
    c.req.header("x-terraform-integration") === "cloud" &&
    c.req.header("terraform-version")
    ? "canceled"
    : r.status;
}

export async function present(
  c: Ctx,
  items: RunRecord | RunRecord[],
  status = 200,
  meta: Row = {},
) {
  const include = new Set(
    new URL(c.req.url).searchParams
      .getAll("include")
      .flatMap((v) => v.replaceAll("_", "-").split(",")),
  );
  const wants = (field: string) =>
    [...include].some((key) => key === field || key.startsWith(field + "."));
  const included = new Map<string, Row>();
  const allowed = new Map<string, ReturnType<typeof permissions>>();
  const p = c.var.principal;
  const list = Array.isArray(items) ? items : [items];
  const data = await Promise.all(
    list.map(async (r) => {
      if (!allowed.has(r.workspaceId))
        allowed.set(r.workspaceId, permissions(c.env, p, r.workspaceId));
      const root = await resource(c.env, r, p, await allowed.get(r.workspaceId));
      root.attributes.status = clientStatus(c, r);
      if (wants("created-by") && personal(r.creator))
        included.set(r.creator.id, {
          type: "users",
          id: r.creator.id,
          attributes: { username: r.creator.name },
        });
      if (wants("workspace.organization") && !included.has("org"))
        included.set("org", await organization(c));
      if (wants("workspace") && !included.has(r.workspaceId))
        included.set(r.workspaceId, await workspaceResource(c.env, r.workspaceId, p));
      if (wants("configuration-version"))
        included.set(r.config.id, configurationResource(r.config));
      for (const phase of ["plan", "apply"] as const)
        if (include.has(phase) && (phase === "plan" || !r.planOnly))
          included.set(phaseId(r, phase), await phaseData(c.env, r, p, phase));
      return root;
    }),
  );
  return json(Array.isArray(items) ? data : data[0], status, {
    ...meta,
    included: [...included.values()],
  });
}

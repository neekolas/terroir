import { installAllows } from "../state/install";
import { gatewayRevision } from "../gateway";
import type { Phase } from "@terroir-infra/runner-port";
import { getWorkspace } from "../directory";
import { canContinue } from "../identity";
import { workspace, type Env } from "../platform";
import { variableRevision } from "../variables";
import { acceptsCaller, ciAdmissionCurrent, type RunRecord, type Pins } from "./model";

export async function checkPins(env: Env, r: RunRecord, phase: Phase): Promise<Pins | null> {
  if (r.bootstrap && !(await installAllows(env, r, phase))) return null;
  const ws = await getWorkspace(env, r.workspaceId);
  if (
    !ws ||
    (r.projectId !== undefined && r.projectId !== ws.projectId) ||
    ws.executionMode !== "remote" ||
    ws.bootstrap !== r.bootstrap ||
    ws.terraformVersion !== r.terraformVersion ||
    ws.workingDirectory !== r.workingDirectory ||
    (r.options.isDestroy && !ws.allowDestroyPlan)
  )
    return null;
  if (r.planOnly && !r.automation && !ws.speculativeEnabled) return null;
  if (phase === "apply" && r.automation === "trigger" && r.autoApply && !ws.autoApplyRunTrigger)
    return null;
  if (r.bootstrap && (r.automation || r.autoApply || r.planOnly)) return null;
  if (phase === "apply") {
    if (!(await ciAdmissionCurrent(env, r))) return null;
    if (!r.automation || !r.autoApply) {
      if (
        !r.confirmedBy ||
        !acceptsCaller(r, r.confirmedBy) ||
        !(await canContinue(env, r.confirmedBy, r.bootstrap ? "owner" : "apply", ws.id)) ||
        (r.manageTokens &&
          (!r.bootstrap || !(await canContinue(env, r.confirmedBy, "tokens", ws.id))))
      )
        return null;
    }
  } else if (
    !r.automation &&
    !(await canContinue(env, r.creator, r.planOnly ? "plan" : "queue", ws.id))
  )
    return null;
  const store = workspace(env, ws.id);
  if (r.automation && (await store.configurationHeads()).applied?.id !== r.config.id) return null;
  const generation = await store.generation();
  // A failed writer may have made real changes without a single checkpoint.
  // Approval cannot survive that incident even if serial and lineage match.
  if (!r.planOnly && r.admissionGeneration !== generation) return null;
  const head = await store.head();
  const pins = {
    generation,
    gateway: await gatewayRevision(env, ws.id),
    head: head ? { id: head.id, lineage: head.lineage, serial: head.serial } : null,
    variables: await variableRevision(env, ws.id),
  };
  if (phase === "apply") {
    const old = r.pins;
    if (
      !old ||
      pins.generation !== old.generation ||
      pins.gateway !== old.gateway ||
      pins.variables !== old.variables ||
      pins.head?.id !== old.head?.id ||
      pins.head?.serial !== old.head?.serial ||
      pins.head?.lineage !== old.head?.lineage ||
      !r.plan.result?.savedPlan
    )
      return null;
  }
  return pins;
}

import type { RunStatus } from "@terroir-infra/domain";
import { Cron } from "croner";
import { fail } from "../platform";

export function next(expr: unknown, after: number) {
  if (typeof expr !== "string" || expr.length > 100 || !/^[\d,*/-]+( [\d,*/-]+){4}$/.test(expr))
    fail(422, "Use a five-field UTC cron expression");
  try {
    const date = new Cron(expr, { timezone: "UTC", paused: true }).nextRun(new Date(after * 1000));
    if (date) return date.getTime() / 1000;
  } catch {
    /* report a stable validation error */
  }
  fail(422, "Invalid UTC schedule");
}

export interface ScheduleClock {
  revision: number;
  auto_apply: number;
  enabled: number;
  cron: string;
  paused: number;
  scheduled_cron: string | null;
  pending_slot: string | null;
  pending_kind: "scheduled" | "drift" | null;
  pending_revision: number | null;
  pending_policy: "manual-check" | "scheduled" | "auto-apply" | null;
  pending_run: string | null;
  checked: number;
  run_checked: number | null;
}

// Idle -> claim one due UTC slot -> dispatch -> observe -> complete. A crash
// resumes the pending operation. Never advance the other clock, even on a tie.
export function scheduleStep(s: ScheduleClock, now: number) {
  if (s.pending_run) return { kind: "observe", runId: s.pending_run } as const;
  if (s.pending_slot) {
    if (!s.pending_kind) fail(503, "Schedule claim is incomplete");
    return {
      kind: "dispatch",
      operation: s.pending_policy === "manual-check" ? "manual-check" : s.pending_kind,
      slot: s.pending_slot,
      autoApply: s.pending_policy === "auto-apply" && s.pending_revision === s.revision,
    } as const;
  }
  if (s.paused) return { kind: "idle" } as const;
  const runChecked = s.run_checked ?? s.checked;
  const drift = s.enabled ? next(s.cron, s.checked) : Infinity;
  const scheduled = s.scheduled_cron ? next(s.scheduled_cron, runChecked) : Infinity;
  const time = Math.min(drift, scheduled);
  if (time > now) return { kind: "idle" } as const;
  const operation = scheduled <= drift ? "scheduled" : "drift";
  const slot = operation + ":" + time;
  return {
    kind: "claim",
    operation,
    autoApply: operation === "scheduled" && !!s.auto_apply,
    slot,
    values: [
      operation === "drift" ? time : s.checked,
      operation === "scheduled" ? time : runChecked,
      slot,
      operation,
    ],
  } as const;
}

// Deletion may have reserved the workspace since the schedule was read.
const workspaceAvailable = `EXISTS(
  SELECT 1 FROM workspaces WHERE id=schedules.workspace_id AND NOT bootstrap AND delete_token IS NULL)`;

export const claimSlot = `UPDATE schedules SET checked=?1,run_checked=?2,pending_slot=?3,pending_kind=?4,
  pending_revision=revision,
  pending_policy=CASE WHEN ?4='scheduled' AND auto_apply THEN 'auto-apply' ELSE 'scheduled' END
  WHERE workspace_id=?5 AND revision=?6 AND checked=?7 AND coalesce(run_checked,checked)=?8
    AND pending_slot IS NULL AND NOT paused AND ${workspaceAvailable}`;

export const manualCheck = `UPDATE schedules SET pending_slot=?,pending_kind='drift',
  pending_revision=revision,pending_policy='manual-check'
  WHERE workspace_id=? AND pending_slot IS NULL AND ${workspaceAvailable}`;

// Only reset the clock that changed. Both share one failure streak.
const driftChanged = "(cron<>?1 OR paused<>?4)";
const runChanged = "(scheduled_cron IS NOT ?2 OR auto_apply<>?3 OR paused<>?4)";
const policyChanged = `(${driftChanged} OR ${runChanged})`;

export const scheduleConflict =
  "This schedule changed or is in use. Wait for any automatic apply to finish, then refresh and try again.";

// A parked plan keeps its lease. A pause keeps the failure evidence until
// resume. Saving an unchanged policy cannot discard an in-flight outcome.
export const editSchedule = `UPDATE schedules SET cron=?1,scheduled_cron=?2,auto_apply=?3,paused=?4,
  failures=CASE WHEN NOT ?4 AND ${policyChanged} THEN 0 ELSE failures END,
  revision=revision+${policyChanged},
  checked=CASE WHEN ${driftChanged} THEN unixepoch() ELSE checked END,
  run_checked=CASE WHEN ${runChanged} THEN unixepoch() ELSE coalesce(run_checked,checked) END
  WHERE workspace_id=?5 AND revision=?6 AND policy_editable`;

// A run may start before the worker attaches pending_run. The caller must
// verify the deterministic ID for the returned slot even in that window.
export const scheduleAuthorization = `SELECT s.pending_slot FROM schedules s
  JOIN workspaces w ON w.id=s.workspace_id
  WHERE s.workspace_id=? AND s.pending_revision=s.revision AND NOT s.paused AND s.auto_apply
    AND s.pending_kind='scheduled' AND s.pending_policy='auto-apply'
    AND (s.pending_run IS NULL OR s.pending_run=?) AND NOT w.bootstrap AND w.delete_token IS NULL`;

// A run that lost its automatic approval waits for a person, possibly for days.
// Hold the slot like any other scheduled plan, so that the schedule stays
// editable and the workspace deletable. Attach the run if the worker has not.
export const surrenderApproval = `UPDATE schedules SET pending_policy='scheduled',pending_run=?1
  WHERE workspace_id=?2 AND pending_slot=?3 AND pending_kind='scheduled' AND pending_policy='auto-apply'
    AND (pending_run IS NULL OR pending_run=?1)`;

// The run machine settles an expired approval as discarded. Neither a human
// decision nor an expiry tells us whether a drift check succeeded.
export function scheduleOutcome(status: RunStatus, hasChanges: boolean) {
  switch (status) {
    case "applied":
      return "healthy";
    case "planned_and_finished":
      return hasChanges ? "drifted" : "healthy";
    case "errored":
      return "errored";
    case "canceled":
    case "force_canceled":
    case "discarded":
      return "ignored";
    default:
      return null;
  }
}

// Release exactly the observed slot and run. Stale outcomes release only the
// claim. A manual check may update evidence but never the failure streak.
export const completeSlot = `UPDATE schedules SET
  status=CASE WHEN outcome='ignored' OR (outcome='errored' AND status='drifted') THEN status ELSE outcome END,
  failures=CASE WHEN outcome='ignored' OR pending_policy='manual-check' THEN failures
    WHEN outcome='errored' THEN failures+1 ELSE 0 END,
  paused=paused OR pause,revision=revision+pause,
  last_checked_at=CASE WHEN outcome='ignored' THEN last_checked_at ELSE ?2 END,
  last_attempt_run_id=CASE WHEN outcome='ignored' THEN last_attempt_run_id ELSE ?3 END,
  drifted_at=CASE WHEN outcome='drifted' THEN ?2 WHEN outcome='healthy' THEN NULL ELSE drifted_at END,
  run_id=CASE WHEN outcome='ignored' OR (outcome='errored' AND status='drifted') THEN run_id ELSE ?3 END,
  pending_slot=NULL,pending_run=NULL,pending_kind=NULL,pending_revision=NULL,pending_policy=NULL
  FROM (SELECT workspace_id AS ws,
      CASE WHEN pending_revision=revision THEN ?1 ELSE 'ignored' END AS outcome,
      CASE WHEN pending_revision=revision AND pending_policy<>'manual-check' AND ?1='errored'
        AND failures>=4 AND NOT paused THEN 1 ELSE 0 END AS pause
    FROM schedules WHERE workspace_id=?4 AND pending_slot=?5 AND pending_run IS ?3) AS attempt
  WHERE workspace_id=attempt.ws`;

export interface Delivery {
  edge: string;
  upstream: string;
  destination: string;
  revision: number;
  auto_apply: number;
  destination_revision: number | null;
  delivery_id: string | null;
}

// A new lease has a fresh owner but the original run identity. Replaying an
// uncertain delivery may recover that run. Never start a second auto-apply.
export function deliveryStep(job: Delivery, token: string) {
  const owner = [job.edge, job.upstream, token] as const;
  return {
    key: job.edge + ":" + job.upstream,
    destinationRevision: job.destination_revision ?? undefined,
    autoApply: job.destination_revision === job.revision && !!job.auto_apply,
    owner,
    values: [token, job.edge, job.upstream, job.delivery_id, job.revision],
  };
}

// The queue row is deleted after delivery. Compare the run's original pin
// against the primary directory again, even when the same flag is still on.
export const triggerAuthorization = `SELECT 1 FROM workspaces
  WHERE id=? AND revision=? AND NOT bootstrap AND delete_token IS NULL
  AND json_extract(settings,'$.autoApplyRunTrigger')=1`;

// Ready -> claimed (also reclaim after lease expiry) -> acknowledged/deleted
// or delayed. Only an explicit, approval-gated retry can leave exhaustion.
export const claimDelivery = `UPDATE trigger_queue
  SET claimed_until=unixepoch()+120,delivery_id=?,destination_revision=NULL
  WHERE edge=? AND upstream=? AND delivery_id IS ?
    AND claimed_until<=unixepoch() AND retry<=unixepoch() AND attempts<5
    AND EXISTS(SELECT 1 FROM run_triggers e JOIN workspaces d ON d.id=e.destination
      JOIN workspaces s ON s.id=e.source WHERE e.id=trigger_queue.edge
      AND d.revision=? AND NOT d.bootstrap AND d.delete_token IS NULL AND s.delete_token IS NULL)`;

export const retryDelivery = `UPDATE trigger_queue SET retry=0,attempts=0,
  destination_revision=NULL,delivery_id=lower(hex(randomblob(16))),failure=NULL
  WHERE edge=? AND delivery_id=? AND attempts>=5
    AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND delete_token IS NULL)
    AND EXISTS(SELECT 1 FROM workspaces WHERE id=? AND delete_token IS NULL AND bootstrap=0)`;

export const delayDelivery = `UPDATE trigger_queue SET attempts=attempts+1,retry=unixepoch()+300,
  claimed_until=0,failure=? WHERE edge=? AND upstream=? AND delivery_id=? AND claimed_until>0`;
export const acknowledgeDelivery =
  "DELETE FROM trigger_queue WHERE edge=? AND upstream=? AND delivery_id=? AND claimed_until>0";

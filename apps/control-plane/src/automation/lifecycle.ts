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
  enabled: number;
  cron: string;
  paused: number;
  scheduled_cron: string | null;
  pending_slot: string | null;
  pending_kind: "scheduled" | "drift" | null;
  pending_run: string | null;
  checked: number;
  run_checked: number | null;
}

// Idle -> claim one due UTC slot -> dispatch -> observe -> complete. A crash
// resumes the pending operation. Never advance the other clock, even on a tie.
export function scheduleStep(s: ScheduleClock, now: number) {
  if (s.pending_run) return { kind: "observe", runId: s.pending_run } as const;
  if (s.pending_slot) return { kind: "dispatch" } as const;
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
    slot,
    values: [
      operation === "drift" ? time : s.checked,
      operation === "scheduled" ? time : runChecked,
      slot,
      operation,
    ],
  } as const;
}

export const claimSlot = `UPDATE schedules SET checked=?,run_checked=?,pending_slot=?,pending_kind=?
  WHERE workspace_id=? AND revision=? AND checked=? AND coalesce(run_checked,checked)=?
    AND pending_slot IS NULL AND NOT paused`;

// Success replaces health evidence. Failure changes only the last attempt if
// drift is still unresolved. A late observation cannot finish a different slot.
export const completeSlot = `UPDATE schedules SET
  status=CASE WHEN ?1 THEN ?2 WHEN status='drifted' THEN status ELSE 'errored' END,
  failures=CASE WHEN ?1 THEN 0 ELSE failures+1 END,
  paused=CASE WHEN NOT ?1 AND failures>=4 THEN 1 ELSE paused END,
  revision=revision + CASE WHEN NOT ?1 AND failures>=4 AND NOT paused THEN 1 ELSE 0 END,
  last_checked_at=?3,last_attempt_run_id=?4,
  drifted_at=CASE WHEN NOT ?1 THEN drifted_at WHEN ?2='drifted' THEN ?3 END,
  run_id=CASE WHEN NOT ?1 AND status='drifted' THEN run_id ELSE ?4 END,
  pending_slot=NULL,pending_run=NULL,pending_kind=NULL
  WHERE workspace_id=?5 AND pending_slot=?6`;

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

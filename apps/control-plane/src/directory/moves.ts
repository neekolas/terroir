import { fail, run, workspace, type Env, type Principal } from "../platform";

export const moveReason = "The workspace moved to another project.";

// Terraform may already be changing infrastructure with the current project's
// inputs. Stopping it could leave a partial result, so the move waits instead.
export async function requireNoApply(env: Env, ids: string[]) {
  const applying = await Promise.all(ids.map((id) => workspace(env, id).applying()));
  if (applying.some(Boolean))
    fail(
      409,
      "An apply is running or has not been confirmed as stopped. Settle it, then move the workspace.",
    );
}

async function cancelQueue(env: Env, id: string, actor: Principal, moved: boolean) {
  let page = await workspace(env, id).queuePage();
  for (;;) {
    const results = await Promise.allSettled(
      page.slots.map(({ runId }) => run(env, runId).cancelMoved(actor, moved)),
    );
    if (results.some((r) => r.status === "rejected"))
      console.warn("Some runs not canceled after move", id);
    if (!page.next) return;
    page = await workspace(env, id).queuePage(page.next);
  }
}

// Call this even when the outcome of a move is unknown. Each run compares its
// own project with the committed one, so nothing stops unless the move happened.
// Runs repeat that check later, so a failure here only delays the cancellation.
export async function cancelPending(env: Env, ids: string[], actor: Principal, moved: string[]) {
  const results = await Promise.allSettled(
    ids.map((id) => cancelQueue(env, id, actor, moved.includes(id))),
  );
  for (const [i, result] of results.entries())
    if (result.status === "rejected") console.warn("Runs not canceled after move", ids[i]);
}

import { fail, run, workspace, type Env, type Principal } from "../platform";

export const moveReason = "The workspace moved to another project.";

// Terraform may already be changing infrastructure with the current project's
// inputs. Stopping it could leave a partial result, so the move waits instead.
export async function requireNoApply(env: Env, ids: string[]) {
  const applying = await Promise.all(ids.map((id) => workspace(env, id).applying()));
  if (applying.some(Boolean))
    fail(409, "An apply is in progress. Wait for it to finish, then move the workspace.");
}

async function cancelQueue(env: Env, id: string, actor: Principal) {
  let page = await workspace(env, id).queuePage();
  for (;;) {
    await Promise.all(page.slots.map(({ runId }) => run(env, runId).cancelMoved(actor)));
    if (!page.next) return;
    page = await workspace(env, id).queuePage(page.next);
  }
}

// The move has committed. Each run also compares its project before it starts
// and while it waits for approval, so a failure here only delays the cancellation.
export async function cancelPending(env: Env, ids: string[], actor: Principal) {
  const results = await Promise.allSettled(ids.map((id) => cancelQueue(env, id, actor)));
  for (const [i, result] of results.entries())
    if (result.status === "rejected") console.warn("Runs not canceled after move", ids[i]);
}

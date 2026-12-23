import { workspace, type Env, type Principal } from "../platform";
import { authorize, getRun, type RunRecord } from "./model";

const commit = ({ creator }: RunRecord) =>
  (creator as { admission?: { claims?: { sha?: string } } }).admission?.claims?.sha;

// What a run uses that the last apply before it did not. It names the inputs that
// changed, never the value of a variable.
export async function changedInputs(env: Env, p: Principal, runId: string) {
  const r = await getRun(env, runId);
  await authorize(env, p, "runs:read", r.workspaceId);
  const { applied } = await workspace(env, r.workspaceId).configurationHeads();
  if (!applied?.runId || applied.runId === r.id) return null;
  const last = await getRun(env, applied.runId);
  if (last.workspaceId !== r.workspaceId || last.createdAt > r.createdAt) return null;
  const pair = (from?: string, to?: string) => (from === to ? undefined : { from, to });
  return {
    run: last.id,
    configuration: last.config.digest !== r.config.digest,
    commit: pair(commit(last), commit(r)),
    terraform_version: pair(last.terraformVersion, r.terraformVersion),
    working_directory: pair(last.workingDirectory, r.workingDirectory),
    // Unknown until the plan has started. A run can also bring its own.
    variables:
      !!(r.sealedVariables || last.sealedVariables) ||
      (r.pins && last.pins && last.pins.variables !== r.pins.variables),
  };
}

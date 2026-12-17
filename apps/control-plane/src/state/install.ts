import { fail, workspace, type Env } from "../platform";
import type { RunRecord } from "../runs/model";

export interface Install {
  installationId: string;
  fingerprint: string;
  ownerId: string;
  projectId: string;
  workspaceId: string;
  configurationId: string | null;
  configDigest: string | null;
  runId: string | null;
  verifyRunId: string | null;
  headId: string | null;
  verified: boolean;
}

export async function installation(env: Env): Promise<Install | null> {
  const raw = await env.DB.withSession("first-primary")
    .prepare("SELECT record FROM remote_install WHERE singleton=1")
    .first<string>("record");
  if (!raw) return null;
  const row: Install = JSON.parse(raw);
  if (
    env.BOOTSTRAP_TOKEN_HASH ||
    row.installationId !== env.TERROIR_INSTALL_ID ||
    row.fingerprint !== env.TERROIR_KEY_FINGERPRINT
  )
    fail(409, "Installation identity changed. Restore the original deployment settings.");
  return row;
}

export async function replaceInstall(env: Env, prior: Install, next: Install) {
  const result = await env.DB.withSession("first-primary")
    .prepare("UPDATE remote_install SET record=? WHERE singleton=1 AND record=?")
    .bind(JSON.stringify(next), JSON.stringify(prior))
    .run();
  if (!result.meta.changes) fail(409, "Installation progress changed. Resume setup.");
}

// Check the persisted pin at admission, dispatch and management token issuance.
// Once verified the original install IDs can never start another apply.
export async function installAllows(env: Env, r: RunRecord, phase: "plan" | "apply") {
  const row = await installation(env);
  if (!row) return !env.TERROIR_INSTALL_ID && !r.installation;
  if (row.verified) return !r.installation;
  if (!r.installation || row.workspaceId !== r.workspaceId) return false;
  const head = await workspace(env, row.workspaceId).head();
  if ((head?.id ?? null) !== row.headId) return false;
  return (
    r.bootstrap &&
    !r.automation &&
    !r.planOnly &&
    !r.autoApply &&
    !r.savePlan &&
    !r.manageTokens &&
    r.creator.kind === "user" &&
    r.creator.owner &&
    row.ownerId === r.creator.id &&
    row.configurationId === r.config.id &&
    row.configDigest === r.config.digest &&
    (phase === "plan" ||
      (r.confirmedBy?.id === row.ownerId &&
        r.confirmedBy.kind === "user" &&
        r.confirmedBy.owner)) &&
    (row.verifyRunId
      ? phase === "plan" && row.verifyRunId === r.id && r.installation === "verify"
      : row.runId === r.id && r.installation === "run")
  );
}

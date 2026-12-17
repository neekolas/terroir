import { fail, type Ctx, type Env } from "../platform";

export interface Upgrade {
  id: string;
  phase: "draining" | "core" | "configuring" | "verifying";
  revision: number;
  ownerId: string;
  workspaceId: string;
  release: string;
  releaseDigest: string;
  configDigest: string | null;
  gatewayDigest: string | null;
  configurationId: string | null;
  runId: string | null;
}
export interface Gate {
  enabled: number;
  revision: number;
  through_id: string;
  checked: number;
  active_upgrade: string | null;
  completed_upgrade: string | null;
}
const primary = (env: Env) => env.DB.withSession("first-primary");

export async function gate(env: Env) {
  const row = await primary(env)
    .prepare("SELECT * FROM deployment_gate WHERE singleton = 1")
    .first<Gate>();
  if (!row) fail(503, "Maintenance gate unavailable");
  return row;
}

export async function maintenanceEnabled(env: Env) {
  return (await gate(env)).enabled !== 0;
}

export function activeUpgrade(env: Env, row: Gate): Upgrade | null {
  if (!row.active_upgrade) return null;
  const active: Upgrade = JSON.parse(row.active_upgrade);
  if (!row.enabled || row.revision !== active.revision) fail(503, "Invalid upgrade revision");
  if (
    (active.phase === "configuring" || active.phase === "verifying") &&
    active.release !== env.TERROIR_VERSION
  )
    fail(503, "Waiting for the target release");
  return active;
}

export async function currentUpgrade(env: Env) {
  return activeUpgrade(env, await gate(env));
}

// Ordinary requests cannot opt into an upgrade. A delayed upgrade request must
// not turn into an ordinary run after the operator reopens admission.
export async function upgradeForRequest(c: Ctx): Promise<Upgrade | null> {
  const expected = c.req.header("X-Terroir-Upgrade");
  const row = await gate(c.env);
  if (!row.enabled && expected === undefined) return null;
  const upgrade = activeUpgrade(c.env, row);
  const p = c.var.principal;
  if (
    !upgrade ||
    upgrade.phase !== "configuring" ||
    expected !== upgrade.id ||
    p.kind !== "user" ||
    !p.owner ||
    p.id !== upgrade.ownerId
  )
    fail(409, "No matching bootstrap upgrade");
  return upgrade;
}

// Compare the whole snapshot including the two claims. A concurrent retry,
// cancellation or lost response cannot assign the same slot to a second ID.
export async function replaceUpgrade(env: Env, prior: Upgrade, next: Upgrade) {
  const result = await primary(env)
    .prepare(
      "UPDATE deployment_gate SET active_upgrade=? WHERE singleton=1 AND enabled=1 AND revision=? AND active_upgrade=?",
    )
    .bind(JSON.stringify(next), prior.revision, JSON.stringify(prior))
    .run();
  if (!result.meta.changes) fail(409, "Upgrade changed. Read the current upgrade before resuming.");
}

async function claim(env: Env, upgrade: Upgrade, key: "configurationId" | "runId", value: string) {
  if (
    upgrade.phase !== "configuring" ||
    !upgrade.configDigest ||
    (key === "runId" && !upgrade.configurationId) ||
    (upgrade[key] !== null && upgrade[key] !== value)
  )
    fail(409, "Upgrade already bound to a different request");
  await replaceUpgrade(env, upgrade, { ...upgrade, [key]: value });
}

export function claimUpgradeConfig(env: Env, upgrade: Upgrade, configurationId: string) {
  return claim(env, upgrade, "configurationId", configurationId);
}

export function claimUpgradeRun(env: Env, upgrade: Upgrade, runId: string) {
  return claim(env, upgrade, "runId", runId);
}

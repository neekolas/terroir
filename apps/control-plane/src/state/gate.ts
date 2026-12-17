import { fail, type Env } from "../platform";

export type Gate = { enabled: number; revision: number; through_id: string; checked: number };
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

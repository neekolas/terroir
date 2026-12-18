import { dashboard, requireEditable } from "../ownership";
import type { Versioned } from "../records";
import { scheduleConflict } from "../automation/lifecycle";
import { fail, workspace, type Ctx, type Env } from "../platform";
import { bootstrapName, type Mode, type Settings, type WorkspaceSettings } from "./input";

export type Table = "projects" | "workspaces";
export interface Entry {
  id: string;
  name: string;
  revision: number;
  settings: string;
  created_at: string;
  updated_at: string;
  project_id?: string;
  delete_token?: string | null;
  safe_delete?: number;
  project_settings?: string;
  execution_mode: Mode;
  drift_status?: string;
  last_checked_at?: string;
  drift_run_id?: string;
}

export interface WorkspaceInfo extends WorkspaceSettings {
  id: string;
  name: string;
  projectId: string;
  executionMode: Mode;
  bootstrap: boolean;
}

export function info(row: Entry): WorkspaceInfo {
  const s: WorkspaceSettings = JSON.parse(row.settings);
  const project: Settings = JSON.parse(row.project_settings!);
  return {
    ...s,
    id: row.id,
    name: row.name,
    projectId: row.project_id!,
    executionMode: s.mode ?? project.mode ?? row.execution_mode,
    bootstrap: row.name === bootstrapName,
  };
}

export function select(table: Table) {
  const join = table === "workspaces";
  return `SELECT d.*, o.execution_mode
    ${join ? ",p.settings AS project_settings,s.status AS drift_status,s.last_checked_at,s.run_id AS drift_run_id" : ""}
    FROM ${table} d CROSS JOIN organization_settings o
    ${join ? "JOIN projects p ON p.id=d.project_id LEFT JOIN schedules s ON s.workspace_id=d.id" : ""}`;
}

// The primary directory row is both a name reservation and a coalescing
// outbox. An interrupted publication is completed on the next single read.
// Never copy derived permissions or inherited defaults into an actor.
async function publish(env: Env, row: Entry) {
  const actor = row.project_id
    ? workspace(env, row.id)
    : env.PROJECTS.getByName("project:" + row.id);
  const settings: Settings = JSON.parse(row.settings);
  const next = {
    id: row.id,
    revision: row.revision,
    name: row.name,
    projectId: row.project_id,
    ...settings,
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = (await actor.readRecord("settings")) as Versioned<typeof next>;
    const saved = current.value;
    if (saved && saved.id !== row.id) throw new Error("Incorrect directory actor");
    if (saved && saved.revision > row.revision) return false;
    if (
      saved?.revision === row.revision ||
      (await actor.compareAndSet("settings", current.version, next))
    )
      return true;
  }
  fail(409, "Directory changed. Read it again.");
}

async function lookup(env: Env, table: Table, key: string, byName = false) {
  const row = await env.DB.withSession("first-primary")
    .prepare(select(table) + " WHERE d." + (byName ? "name" : "id") + "=?")
    .bind(key)
    .first<Entry>();
  if (row && !(await publish(env, row))) fail(409, "Directory changed. Read it again.");
  return row;
}

export async function entry(c: Ctx, table: Table, key = c.req.param("id"), byName = false) {
  if (c.req.param("org") && c.req.param("org") !== c.env.ORG_NAME)
    fail(404, "Organization not found.");
  const row = await lookup(c.env, table, key!, byName);
  if (!row) fail(404, table === "workspaces" ? "Workspace not found." : "Project not found.");
  return row;
}

export async function getWorkspace(env: Env, id: string): Promise<WorkspaceInfo | null> {
  const row = await lookup(env, "workspaces", id);
  if (row?.delete_token) fail(409, "Workspace deletion in progress.");
  return row ? info(row) : null;
}

export async function write(statement: D1PreparedStatement) {
  try {
    const result = await statement.run();
    if (!result.meta.changes) fail(409, "This resource changed. Read it again.");
  } catch (error) {
    const msg = String(error);
    if (msg.includes("Schedule policy in use")) fail(409, scheduleConflict);
    if (msg.includes("UNIQUE constraint failed")) fail(422, "Name already taken.");
    if (msg.includes("FOREIGN KEY constraint failed"))
      fail(422, "A related resource is missing or still in use.");
    throw error;
  }
}

export async function save(
  c: Ctx,
  id: string,
  name: string,
  s: Settings,
  previous?: Entry,
  project?: string,
) {
  const table = project ? "workspaces" : "projects";
  if (previous) {
    const prior = JSON.parse(previous.settings);
    requireEditable(c, prior.managed);
    if (
      project &&
      dashboard(c) &&
      "assessmentsEnabled" in s &&
      prior.assessmentsEnabled !== s.assessmentsEnabled
    ) {
      // Schedule writes also advance this workspace's revision.
      requireEditable(
        c,
        await c.var.db
          .prepare("SELECT managed FROM schedules WHERE workspace_id=?")
          .bind(id)
          .first("managed"),
      );
    }
  }
  const saved = { ...s, managed: !dashboard(c) };
  const fields = project ? ["name", "settings", "project_id"] : ["name", "settings"];
  const values = [name, JSON.stringify(saved), ...(project ? [project] : [])];
  const db = c.var.db;
  if (!previous) {
    await write(
      db
        .prepare(
          `INSERT INTO ${table} (id,${fields.join(",")}) VALUES (?,${fields.map(() => "?").join(",")})`,
        )
        .bind(id, ...values),
    );
  } else {
    await write(
      db
        .prepare(`UPDATE ${table} SET ${fields.map((f) => f + "=?").join(",")},
        revision=revision+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=? AND revision=? ${project ? "AND delete_token IS NULL" : ""}`)
        .bind(...values, id, previous.revision),
    );
  }
  return entry(c, table, id);
}

export async function move(c: Ctx, ids: Map<string, number>, dest: string) {
  // Recheck every source revision in the same statement as the move.
  const expected = JSON.stringify(Object.fromEntries(ids));
  await write(
    c.var.db
      .prepare(`WITH requested AS MATERIALIZED (
      SELECT w.id FROM json_each(?) j JOIN workspaces w ON w.id=j.key AND w.revision=j.value
      WHERE w.delete_token IS NULL AND w.bootstrap=0
    ) UPDATE workspaces SET project_id=?,settings=json_set(settings,'$.managed',json(?)),revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id IN requested AND (SELECT count(*) FROM requested)=?`)
      .bind(expected, dest, JSON.stringify(!dashboard(c)), ids.size),
  );
  await Promise.all([...ids.keys()].map((id) => entry(c, "workspaces", id)));
}

export async function deleteWorkspace(c: Ctx, row: Entry, safe: boolean) {
  if (row.name === bootstrapName) fail(403, "Bootstrap workspace deletion is disabled.");
  const db = c.var.db;
  const token = row.delete_token ?? crypto.randomUUID();
  if (!row.delete_token) {
    await write(
      db
        .prepare(
          "UPDATE workspaces SET delete_token=?,safe_delete=? WHERE id=? AND revision=? AND delete_token IS NULL",
        )
        .bind(token, Number(safe), row.id, row.revision),
    );
  } else if (Boolean(row.safe_delete) !== safe) fail(409, "Retry the original deletion method.");
  const actor = workspace(c.env, row.id);
  const conflict = await actor.beginDelete(safe, token);
  if (conflict) {
    await db
      .prepare(
        "UPDATE workspaces SET delete_token=NULL,safe_delete=NULL WHERE id=? AND delete_token=?",
      )
      .bind(row.id, token)
      .run();
    fail(409, conflict);
  }
  // A lost response may already have committed. Keep the fence on any
  // ambiguous outcome. Repeating DELETE resumes with the same token.
  try {
    await write(
      db.prepare("DELETE FROM workspaces WHERE id=? AND delete_token=?").bind(row.id, token),
    );
  } catch (error) {
    const live = await c.env.DB.withSession("first-primary")
      .prepare("SELECT delete_token FROM workspaces WHERE id=?")
      .bind(row.id)
      .first<Entry>();
    if (!live) return;
    if (live.delete_token !== token) await actor.abortDelete(token);
    throw error;
  }
}

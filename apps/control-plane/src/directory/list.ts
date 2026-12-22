import { pageMeta } from "@terroir-infra/tfe-protocol";
import { visibility } from "../identity";
import { latestRunId } from "../runs";
import { fail, json, run, type Ctx } from "../platform";
import { select, type Entry, type Table } from "./store";

export function pagination(c: Ctx) {
  const page = Number(c.req.query("page[number]") ?? 1),
    size = Number(c.req.query("page[size]") ?? 20);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 100 ||
    !Number.isSafeInteger(page * size)
  )
    fail(422, "Invalid page number or page size (1–100).");
  return {
    size,
    offset: (page - 1) * size,
    meta(count: number) {
      return pageMeta(page, size, count);
    },
  };
}

export function pageOf(c: Ctx, rows: unknown[]) {
  const { size, offset, meta } = pagination(c);
  return json(rows.slice(offset, offset + size), 200, { meta: meta(rows.length) });
}

function csv(params: URLSearchParams, key: string) {
  return params
    .getAll(key)
    .flatMap((v) => v.split(","))
    .filter(Boolean);
}

// go-tfe sends empty values for key-only queries. Use JSON equality in
// SQLite to preserve case, including uppercase keys from Terraform 1.16+.
function tagFilters(params: URLSearchParams) {
  const indexed = new Map<string, { key?: string; value?: string }>();
  for (const [name, value] of params) {
    if (!name.startsWith("filter[tagged]")) continue;
    const match = /^filter\[tagged\]\[([0-9]+)\]\[(key|value)\]$/.exec(name);
    if (!match) fail(422, "Invalid tag filter.");
    const field = match[2] as "key" | "value";
    const item = indexed.get(match[1]) ?? {};
    if (field in item) fail(422, "Duplicate tag filter.");
    item[field] = value;
    indexed.set(match[1], item);
  }
  const required = [...indexed.values(), ...csv(params, "search[tags]").map((key) => ({ key }))];
  const excluded = csv(params, "search[exclude-tags]").map((key) => ({ key, exclude: true }));
  if (required.some((t) => !t.key)) fail(422, "Each tag filter needs a key.");
  const filters = new Map(
    [...required, ...excluded].map((filter) => [JSON.stringify(filter), filter]),
  );
  // The query checks every filter against every visible row. A workspace has
  // at most 25 direct and 25 inherited tags, so no useful filter is longer.
  if (filters.size > 50) fail(422, "Use at most 50 tag filters.");
  return [...filters.values()];
}

type Access = Awaited<ReturnType<typeof visibility>>;

export function allowedProjects(visible: Access) {
  return Object.fromEntries(
    [...visible.workspaceIds].map((id) => [id, visible.workspaceProjects.get(id)]),
  );
}

// Run history stays with its actors. Resolve run-dependent filters only
// for a bounded, already authorized candidate set before cutting a page.
async function currentRuns(c: Ctx, sql: string, values: string[], visible: Access) {
  const candidates = await c.var.db
    .prepare("SELECT id FROM (" + sql + ") LIMIT 201")
    .bind(...values)
    .all<{ id: string }>();
  const ids = candidates.results.filter((row) =>
    visible.workspacePermissions.get(row.id)?.has("runs:read"),
  );
  if (candidates.results.length > 200)
    fail(422, "Narrow current-run queries to at most 200 workspaces.");
  const current: Record<string, { status: string; createdAt: string }> = {};
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(
      ids.slice(i, i + 8).map(async ({ id }) => {
        const latest = await latestRunId(c.env, id);
        if (!latest) return;
        const summary = await run(c.env, latest).snapshot();
        if (summary && summary.workspaceId === id)
          current[id] = { status: summary.status, createdAt: summary.createdAt };
      }),
    );
  }
  return JSON.stringify(current);
}

export async function listing(c: Ctx, table: Table, producer?: string) {
  const params = new URL(c.req.url).searchParams;
  const { size, offset, meta } = pagination(c);
  const visible = await visibility(c.env, c.var.principal);
  const ws = table === "workspaces";
  const conditions = [
    ws
      ? "(d.id,d.project_id) IN (SELECT key,value FROM json_each(?))"
      : "d.id IN (SELECT value FROM json_each(?))",
  ];
  const values = [JSON.stringify(ws ? allowedProjects(visible) : [...visible.projectIds])];
  function where(sql: string, ...args: string[]) {
    conditions.push(sql);
    values.push(...args);
  }
  if (producer) {
    // List effective peers without materializing inherited grants. Bind both
    // sides to the projects checked by visibility, even if either moves.
    const project = visible.workspaceProjects.get(producer);
    if (!project) fail(404, "Workspace not found.");
    where(
      `EXISTS (SELECT 1 FROM workspaces src
       WHERE src.id=? AND src.project_id=? AND src.bootstrap=0 AND src.id<>d.id AND (
        src.global_remote_state=1 OR (src.project_remote_state=1 AND src.project_id=d.project_id)
        OR EXISTS (SELECT 1 FROM remote_state_consumers r
                   WHERE r.producer_id=src.id AND r.consumer_id=d.id)))`,
      producer,
      project,
    );
  }
  const search = params.get(ws ? "search[name]" : "q") ?? params.get("name");
  if (search) where("instr(lower(d.name),lower(?))>0", search);
  const wildcard = params.get("search[wildcard-name]");
  if (wildcard) {
    if (!/^[a-zA-Z0-9_* -]{1,128}$/.test(wildcard)) fail(422, "Invalid wildcard pattern.");
    where("d.name GLOB ?", wildcard);
  }
  const names = csv(params, "filter[names]");
  if (names.length) {
    // Project names are unique ignoring case. Workspace names retain exact matching.
    const field = ws ? "d.name" : "d.name COLLATE NOCASE";
    where(field + " IN (SELECT value FROM json_each(?))", JSON.stringify(names));
  }
  const project = params.get("filter[project][id]");
  if (ws && project) where("d.project_id=?", project);
  const filters = tagFilters(params);
  if (filters.length) {
    // Direct bindings shadow inherited ones. Test the whole filter set
    // before computing totals, ordering, or selecting a page.
    const tags =
      `SELECT value AS tag FROM json_each(d.settings,'$.tags')` +
      (ws
        ? `
      UNION ALL SELECT t.value FROM json_each(p.settings,'$.tags') t
      WHERE NOT EXISTS (SELECT 1 FROM json_each(d.settings,'$.tags') own
        WHERE own.value->>'key'=t.value->>'key')`
        : "");
    where(
      `NOT EXISTS (SELECT 1 FROM json_each(?) f
      WHERE COALESCE(f.value->>'exclude',0)=EXISTS (
        SELECT 1 FROM (${tags})
        WHERE tag->>'key'=f.value->>'key' AND
        (COALESCE(f.value->>'value','')='' OR tag->>'value'=f.value->>'value')))`,
      JSON.stringify(filters),
    );
  }
  const sort = params.get("sort") ?? "name";
  const column = sort.replace(/^-/, "");
  let order =
    column === "created-at" ? "d.created_at" : column === "updated-at" ? "d.updated_at" : "d.name";
  let sql = select(table);
  const statuses = csv(params, "filter[current-run][status]");
  if (ws && (column === "current-run.created-at" || statuses.length)) {
    const current = await currentRuns(
      c,
      sql + " WHERE " + conditions.join(" AND "),
      values,
      visible,
    );
    sql += " LEFT JOIN json_each(?) latest ON latest.key=d.id";
    values.unshift(current);
    if (statuses.length)
      where(
        "latest.value->>'status' IN (SELECT value FROM json_each(?))",
        JSON.stringify(statuses),
      );
    if (column === "current-run.created-at") order = "latest.value->>'createdAt'";
  }
  sql += " WHERE " + conditions.join(" AND ");
  const db = c.var.db;
  const [count, results] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).bind(...values),
    db
      .prepare(
        sql +
          ` ORDER BY ${order} ${sort.startsWith("-") ? "DESC" : "ASC"} NULLS LAST,d.id LIMIT ? OFFSET ?`,
      )
      .bind(...values, size, offset),
  ]);
  return {
    visible,
    rows: results.results as unknown as Entry[],
    meta: meta(Number((count.results[0] as { n: number }).n)),
  };
}

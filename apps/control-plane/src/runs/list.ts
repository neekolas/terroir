import { visibility } from "../identity";
import { fail, type Ctx, type Env } from "../platform";
import { getRun, type RunRecord } from "./model";
import { page, pagination } from "./paging";
import { clientStatus, present } from "./presentation";
import { referencePages, references } from "./references";

function operation(r: RunRecord) {
  if (r.savePlan) return "save_plan";
  if (r.options.isDestroy) return "destroy";
  if (r.options.refreshOnly) return "refresh_only";
  return r.planOnly ? "plan_only" : "plan_and_apply";
}

function filter(c: Ctx) {
  const statuses = c.req.query("filter[status]")?.split(",");
  const operations = c.req.query("filter[operation]")?.split(",");
  const search = c.req.query("search[basic]")?.toLowerCase();
  const commit = c.req.query("search[commit]");
  const user = c.req.query("search[user]");
  if (!statuses && !operations && !search && !commit && !user) return;
  return (r: RunRecord) => {
    if (statuses && !statuses.includes(clientStatus(c, r))) return false;
    if (operations && !operations.includes(operation(r))) return false;
    if (user && user !== r.creator.name) return false;
    const { admission } = r.creator as { admission?: { claims?: { sha?: string } } };
    if (commit && commit !== admission?.claims?.sha) return false;
    return (
      !search || r.message.toLowerCase().includes(search) || r.id.toLowerCase().includes(search)
    );
  };
}

async function batches<T, R>(values: T[], fn: (value: T) => Promise<R>) {
  const result: R[] = [];
  for (let i = 0; i < values.length; i += 4)
    result.push(...(await Promise.all(values.slice(i, i + 4).map(fn))));
  return result;
}

async function record(env: Env, workspaceId: string, id: string) {
  const r = await getRun(env, id);
  if (r.workspaceId !== workspaceId) fail(503, "Run history unavailable");
  return r;
}

async function visibleWorkspaces(c: Ctx) {
  const { workspacePermissions } = await visibility(c.env, c.var.principal);
  const ids: string[] = [];
  for (const [id, rights] of workspacePermissions) if (rights.has("runs:read")) ids.push(id);
  return ids;
}

export async function listRuns(c: Ctx, ws?: string) {
  const { offset, limit } = page(c);
  const source = c.req.query("filter[source]")?.split(",");
  if (source && !source.includes("tfe-api"))
    return present(c, [], 200, pagination(offset, limit, 0));
  const matches = filter(c);
  if (ws && !matches) {
    const { ids, total } = await references(c.env, ws, "runs", offset, limit);
    const rows = await batches(ids, (id) => record(c.env, ws, id));
    return present(c, rows, 200, pagination(offset, limit, total));
  }

  // Merge the newest pending reference of each workspace. Within one
  // workspace the index defines admission order, including delayed retries.
  // Hold only ordering keys between reads, never a backlog of run snapshots.
  let total = 0;
  async function* history(workspaceId: string) {
    let first = true;
    const width = matches ? 4 : 1;
    for await (const page of referencePages(c.env, workspaceId, "runs")) {
      if (!matches && first) total += page.total;
      first = false;
      for (let i = 0; i < page.ids.length; i += width) {
        const keys = await Promise.all(
          page.ids.slice(i, i + width).map(async (id) => {
            const r = await record(c.env, workspaceId, id);
            if (matches && !matches(r)) return;
            return { workspaceId, id, createdAt: r.createdAt };
          }),
        );
        for (const key of keys) {
          if (!key) continue;
          if (matches) total++;
          yield key;
        }
      }
    }
  }

  const streams = (ws ? [ws] : await visibleWorkspaces(c)).map(history);
  const pending = (
    await batches(streams, async (rows) => {
      const item = await rows.next();
      return item.done ? undefined : { rows, key: item.value };
    })
  ).filter((item) => item !== undefined);
  if (!matches && offset >= total) return present(c, [], 200, pagination(offset, limit, total));
  const rows: RunRecord[] = [];
  let skip = offset;
  while (pending.length && rows.length < limit) {
    const selected = [];
    const needed = limit - rows.length;
    while (pending.length && selected.length < needed) {
      pending.sort(
        (a, b) =>
          a.key.createdAt.localeCompare(b.key.createdAt) || a.key.id.localeCompare(b.key.id),
      );
      const entry = pending.pop()!;
      if (skip) skip--;
      else selected.push(entry.key);
      if (!matches && selected.length === needed) break;
      const next = await entry.rows.next();
      if (!next.done) pending.push({ rows: entry.rows, key: next.value });
    }
    // A planning run can finish between matching its sort key and reading
    // the full page. Count only the snapshot we will return. Resume the
    // same streams to fill gaps, without holding every workspace's runs.
    const values = await batches(selected, ({ workspaceId, id }) => record(c.env, workspaceId, id));
    for (const value of values) {
      if (matches && !matches(value)) total--;
      else rows.push(value);
    }
  }

  // Only filters require reading beyond the requested page for an exact count.
  if (matches)
    await batches(streams, async (rows) => {
      while (!(await rows.next()).done) {
        // Count remaining matches without retaining them.
      }
    });
  // present() rechecks current rights for each workspace on the output page.
  return present(c, rows, 200, pagination(offset, limit, total));
}

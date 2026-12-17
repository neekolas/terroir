import { getObject, putObject } from "../artifacts";
import { fail, workspace, type Env } from "../platform";
import type { Versioned } from "../records";

type Collection = "runs" | "configurations";
export interface Page {
  ids: string[];
  total: number;
}
const capacity = 200;

// Zero is new. A positive ordinal is an attempt with an unknown outcome.
// A concurrent alarm can finish the same append during any await.
interface Cursor {
  get position(): number | "done";
  set position(ordinal: number);
}

function pageKey(ws: string, collection: Collection, end: number) {
  return "history/" + ws + "/" + collection + "/through-" + end;
}
// Only full pages are archived. Positions are one-based and IDs are newest first.
async function archived(env: Env, ws: string, collection: Collection, position: number) {
  const end = Math.ceil(position / capacity) * capacity;
  const bytes = await getObject(env, env.ARTIFACTS_BUCKET, pageKey(ws, collection, end));
  if (!bytes) fail(503, "History page unavailable");
  const page: Page = JSON.parse(new TextDecoder().decode(bytes));
  if (page.total !== end || page.ids.length !== capacity) fail(503, "Invalid history page");
  return page;
}

type Entry =
  | { collection: "runs"; id: string; cursor: Cursor }
  | { collection: "configurations"; id: string; ordinaryOrdinal: number | null };

export async function indexReference(env: Env, ws: string, entry: Entry) {
  const { collection, id: ref } = entry;
  // A fresh configuration POST always gets a new ID. Only runs resume an
  // interrupted append after an eviction.
  const cursor: Cursor = entry.collection === "runs" ? entry.cursor : { position: 0 };
  const store = workspace(env, ws);
  const key = "index:" + collection;
  for (let attempt = 0; attempt < 12; attempt++) {
    const position = cursor.position;
    if (position === "done") return;
    const old: Versioned<Page> = await store.readRecord(key);
    const page = old.value ?? { ids: [], total: 0 };
    if (page.ids.includes(ref)) return;
    if (position > 0 && position <= page.total - page.ids.length) {
      const prior = await archived(env, ws, collection, position);
      if (prior.ids[prior.total - position] === ref) return;
    }
    if (page.ids.length === capacity) {
      // Only archive a full, already committed page. Competing writers copy
      // the same bytes to the same immutable key, never their proposed entry.
      await putObject(
        env,
        env.ARTIFACTS_BUCKET,
        pageKey(ws, collection, page.total),
        new TextEncoder().encode(JSON.stringify(page)),
      );
    }
    // A concurrent alarm can change our intent during any await. Persist the
    // proposed slot first. The CAS publishes both its occupant and the count.
    if (cursor.position !== position) continue;
    const total = page.total + 1;
    cursor.position = total;
    const ids = page.ids.length === capacity ? [ref] : [ref, ...page.ids];
    const committed =
      entry.collection === "configurations"
        ? await store.indexConfiguration(old.version, { ids, total }, entry.ordinaryOrdinal)
        : await store.compareAndSet(key, old.version, { ids, total });
    if (committed) return;
  }
  fail(503, "Concurrent workspace changes. Retry the request.");
}

// Capture one head so a concurrent append cannot shift offsets mid-scan.
// Jump directly to the archive containing the requested position.
export async function* referencePages(env: Env, ws: string, collection: Collection, offset = 0) {
  const index: Versioned<Page> = await workspace(env, ws).readRecord("index:" + collection);
  if (!index.value) return;
  const { ids, total } = index.value;
  yield { ids: ids.slice(offset), total };
  let position = total - Math.max(offset, ids.length);
  while (position > 0) {
    const page = await archived(env, ws, collection, position);
    yield { ids: page.ids.slice(page.total - position), total };
    position = page.total - capacity;
  }
}

export async function references(
  env: Env,
  ws: string,
  collection: Collection,
  offset: number,
  limit: number,
) {
  let total = 0;
  const ids: string[] = [];
  for await (const page of referencePages(env, ws, collection, offset)) {
    total = page.total;
    ids.push(...page.ids.slice(0, limit - ids.length));
    if (ids.length === limit) break;
  }
  return { ids, total };
}

export async function latestRunId(env: Env, ws: string): Promise<string | null> {
  return (await references(env, ws, "runs", 0, 1)).ids[0] ?? null;
}

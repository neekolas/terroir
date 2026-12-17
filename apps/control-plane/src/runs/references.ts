import { getObject, putObject } from "../artifacts";
import { fail, workspace, type Env } from "../platform";
import type { Versioned } from "../records";

type Collection = "runs" | "configurations";
interface Page {
  ids: string[];
  older?: string;
  total: number;
}
const capacity = 200;

// The caller owns the intent. Zero is new, a positive ordinal is an attempt
// with an unknown outcome, and absent means an older caller with no intent.
interface Cursor {
  get position(): number | "done" | undefined;
  set position(ordinal: number);
}

function pageKey(ws: string, collection: Collection, end: number) {
  return "history/" + ws + "/" + collection + "/through-" + end;
}
async function lookup(env: Env, key: string) {
  const bytes = await getObject(env, env.ARTIFACTS_BUCKET, key);
  if (!bytes) return null;
  return JSON.parse(new TextDecoder().decode(bytes)) as Page;
}

async function archived(env: Env, key: string) {
  return (await lookup(env, key)) ?? fail(503, "History page unavailable");
}

async function contains(
  env: Env,
  ws: string,
  collection: Collection,
  page: Page,
  ref: string,
  position: number | undefined,
) {
  if (page.ids.includes(ref)) return true;
  if (position !== undefined) {
    if (!position || position > page.total - page.ids.length) return false;
    const end = Math.ceil(position / capacity) * capacity;
    const proof = await lookup(env, pageKey(ws, collection, end));
    if (proof) {
      if (proof.total !== end || proof.ids.length !== capacity) fail(503, "Invalid history page");
      return proof.ids[end - position] === ref;
    }
  }
  // Legacy attempts have no ordinal. During rollout an older writer may also
  // have archived a known ordinal under a random key. Follow committed links.
  while (page.older) {
    page = await archived(env, page.older);
    if (page.ids.includes(ref)) return true;
  }
  return false;
}

export async function indexReference(
  env: Env,
  ws: string,
  collection: Collection,
  ref: string,
  cursor?: Cursor,
) {
  const store = workspace(env, ws);
  const key = "index:" + collection;
  for (let attempt = 0; attempt < 12; attempt++) {
    const position = cursor?.position;
    if (position === "done") return;
    const old: Versioned<Page> = await store.readRecord(key);
    const page = old.value ?? { ids: [], total: 0 };
    if (await contains(env, ws, collection, page, ref, position)) return;
    let older = page.older;
    if (page.ids.length === capacity) {
      // Only archive a full, already committed page. Competing writers copy
      // the same bytes to the same immutable key, never their proposed entry.
      older = pageKey(ws, collection, page.total);
      await putObject(
        env,
        env.ARTIFACTS_BUCKET,
        older,
        new TextEncoder().encode(JSON.stringify(page)),
      );
    }
    // A concurrent alarm can change our intent during any await. Persist the
    // proposed slot first. The CAS publishes both its occupant and the count.
    if (cursor?.position !== position) continue;
    const total = page.total + 1;
    if (cursor) cursor.position = total;
    const ids = page.ids.length === capacity ? [ref] : [ref, ...page.ids];
    if (await store.compareAndSet(key, old.version, { ids, older, total })) return;
  }
  fail(503, "Concurrent workspace changes. Retry the request.");
}

// Capture one head so a concurrent append cannot shift offsets mid-scan.
// The older links always point to immutable pages.
export async function* referencePages(env: Env, ws: string, collection: Collection) {
  const index: Versioned<Page> = await workspace(env, ws).readRecord("index:" + collection);
  let page = index.value;
  while (page) {
    yield page;
    if (!page.older) return;
    page = await archived(env, page.older);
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
  for await (const page of referencePages(env, ws, collection)) {
    total ||= page.total;
    if (offset >= page.total) break;
    ids.push(...page.ids.slice(offset, offset + limit - ids.length));
    if (ids.length === limit) break;
    offset = Math.max(0, offset - page.ids.length);
  }
  return { ids, total };
}

export async function latestRunId(env: Env, ws: string): Promise<string | null> {
  return (await references(env, ws, "runs", 0, 1)).ids[0] ?? null;
}

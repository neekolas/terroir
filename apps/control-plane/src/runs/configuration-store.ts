// Reservation and completion are separate immutable objects. The workspace
// keeps only unacknowledged publications, never one hot row per upload.
import { getObject, putObject } from "../artifacts";
import { revalidate } from "../identity";
import { ApiError, fail, workspace, type Env, type Principal } from "../platform";
import { startRun } from "./admission";
import { read, sha256, type Configuration } from "./model";

const lifetime = 900;
const outbox = "configuration-publications";
type Publication = {
  cv: Configuration & { digest: string; uploadedAt: string };
  // Rehydrate authority from the original session or token record at dispatch.
  requester?: Pick<Principal, "kind" | "tokenId" | "scope">;
};
type Publications = Record<string, Publication>;

export function deadline(cv: Configuration) {
  return Math.floor(Date.parse(cv.createdAt) / 1000) + lifetime;
}

export async function writeConfiguration(env: Env, cv: Configuration) {
  if (!cv.digest) {
    // Before the first R2 write, mark this workspace as used without exposing
    // an unreadable version in the list. An existing index already proves it.
    await workspace(env, cv.workspaceId).compareAndSet("index:configurations", 0, null);
  }
  const key = cv.configKey + (cv.digest ? ".uploaded.json" : ".pending.json");
  await putObject(env, env.ARTIFACTS_BUCKET, key, new TextEncoder().encode(JSON.stringify(cv)));
}

async function stored(env: Env, ws: string, id: string) {
  const key = "config/" + ws + "/" + id + ".tar.gz";
  const uploaded = key + ".uploaded.json";
  // Avoid racing getObject's missing-envelope check while the final object is appearing.
  const complete = await env.ARTIFACTS_BUCKET.head(uploaded);
  const bytes = await getObject(
    env,
    env.ARTIFACTS_BUCKET,
    complete ? uploaded : key + ".pending.json",
  );
  // Older workspaces may still have the original per-version record.
  const cv: Configuration | null = bytes
    ? JSON.parse(new TextDecoder().decode(bytes))
    : (await read<Configuration>(workspace(env, ws), id)).value;
  if (!cv || cv.workspaceId !== ws || cv.id !== id || cv.configKey !== key)
    fail(404, "Configuration not found");
  return cv;
}

export async function configuration(env: Env, id: string): Promise<Configuration> {
  const parts = /^cv-[a-zA-Z0-9]{16,32}-(ws-[A-Za-z0-9-]+)$/.exec(id);
  if (!parts) fail(404, "Configuration not found");
  const pending = await read<Publications>(workspace(env, parts[1]), outbox);
  return pending.value?.[id]?.cv ?? stored(env, parts[1], id);
}

async function updateLatest(env: Env, cv: Configuration) {
  if (cv.speculative || cv.provisional) return;
  const store = workspace(env, cv.workspaceId);
  for (let i = 0; i < 12; i++) {
    const prior = await read<string>(store, "latest-configuration");
    if (prior.value) {
      if (prior.value === cv.id) return;
      const latest = await configuration(env, prior.value);
      if (
        latest.createdAt > cv.createdAt ||
        (latest.createdAt === cv.createdAt && latest.id > cv.id)
      )
        return;
    }
    if (await store.compareAndSet("latest-configuration", prior.version, cv.id)) return;
  }
  fail(503, "Concurrent configuration uploads. Retry the request.");
}

async function acknowledge(env: Env, cv: Configuration) {
  const store = workspace(env, cv.workspaceId);
  for (let i = 0; i < 12; i++) {
    const { value, version } = await read<Publications>(store, outbox);
    if (!value?.[cv.id]) return;
    delete value[cv.id];
    if (await store.compareAndSet(outbox, version, value)) return;
  }
  // A sweep or a duplicate PUT can acknowledge the same publication later.
}

async function publish(env: Env, { cv, requester }: Publication) {
  await writeConfiguration(env, cv);
  await updateLatest(env, cv);
  if (requester) {
    try {
      // A long-lived personal token must not revive a stale automatic run.
      if (Date.now() >= Date.parse(cv.uploadedAt) + lifetime * 1000)
        fail(410, "Automatic run expired. Queue a run explicitly.");
      const actor = await revalidate(env, { ...requester, id: cv.creator, name: "", owner: false });
      if (!actor) fail(403, "Configuration uploader is no longer authorized");
      await startRun(
        env,
        cv.workspaceId,
        actor,
        cv,
        { "save-plan": cv.provisional, "auto-apply": false },
        "run-" + (await sha256(cv.id)),
      );
    } catch (error) {
      // A rejected admission must never turn into an automatic retry after a
      // permission change. Transport errors replay the same deterministic run.
      if (error instanceof ApiError && error.status < 500) await acknowledge(env, cv);
      throw error;
    }
  }
  await acknowledge(env, cv);
}

export async function sweepConfigurations(env: Env, ws: string) {
  const entries = (await read<Publications>(workspace(env, ws), outbox)).value;
  for (const item of Object.values(entries ?? {})) {
    await publish(env, item).catch(() =>
      console.warn("Configuration publication interrupted", item.cv.id),
    );
  }
}

// The archive alone grants no authority to queue a run. After it is durable,
// recheck the capability and permissions before accepting its digest under CAS.
// The winning timestamp and caller reference never change across retries.
export async function acceptConfiguration(
  env: Env,
  cv: Configuration,
  digest: string,
  check: () => Promise<Principal>,
) {
  const store = workspace(env, cv.workspaceId);
  for (let i = 0; i < 12; i++) {
    const { value, version } = await read<Publications>(store, outbox);
    const active = value?.[cv.id];
    const existing = active?.cv ?? (await stored(env, cv.workspaceId, cv.id));
    if (existing.digest) {
      if (existing.digest !== digest) fail(409, "Configuration is immutable");
      if (active) await publish(env, active);
      return;
    }
    if (value && Object.keys(value).length >= 16)
      fail(503, "Configuration publication backlog. Retry later.");
    const { kind, tokenId, scope } = await check();
    if (deadline(cv) * 1000 <= Date.now()) fail(410, "Configuration upload expired");
    const item: Publication = {
      cv: { ...cv, digest, uploadedAt: new Date().toISOString() },
      requester: cv.autoQueue ? { kind, tokenId, scope } : undefined,
    };
    if (await store.compareAndSet(outbox, version, { ...value, [cv.id]: item })) {
      await publish(env, item);
      return;
    }
  }
  fail(503, "Concurrent configuration uploads. Retry the request.");
}

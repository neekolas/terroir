import { getObject, openStreamedObject } from "../artifacts";
import { audit } from "../events";
import { fail, type Env, type Principal } from "../platform";
import { publishedPlan } from "../runner";
import { planDisplay } from "./display";
import { authorize, getRun } from "./model";

// `caller` runs before the read and again before anything is returned, because
// storage and rendering take time.
export async function readPlan(
  env: Env,
  runId: string,
  redacted: boolean,
  caller: () => Promise<Principal>,
) {
  const permission = redacted ? "plans:read" : "state:read";
  const p = await caller();
  const r = await getRun(env, runId);
  await authorize(env, p, permission, r.workspaceId);
  const result = r.plan.result;
  if (!result?.savedPlan || r.expired) fail(404, "Plan unavailable");
  const key = publishedPlan(r, result.savedPlan).planJsonKey;
  await audit(env, p, "plan.download", r.id, { workspaceId: r.workspaceId });
  let body: Uint8Array<ArrayBuffer> | string;
  if (redacted) {
    const object = await openStreamedObject(env, env.ARTIFACTS_BUCKET, key);
    if (!object) fail(404, "Plan unavailable");
    body = await planDisplay(object.body, result.hasChanges);
  } else {
    body = (await getObject(env, env.ARTIFACTS_BUCKET, key)) ?? fail(404, "Plan unavailable");
  }
  if ((await getRun(env, r.id)).expired) fail(404, "Plan unavailable");
  await authorize(env, await caller(), permission, r.workspaceId);
  return body;
}

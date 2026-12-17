// Run against a disposable local Worker with node tests/state/check.ts. Owner: state.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const origin = new URL(process.env.APP_ORIGIN!);
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(origin.protocol, "https:");
const { TERROIR_TOKEN: token, TERROIR_ORG: org } = process.env;
assert(token && org);

async function request(path: string, method: string, status: number, body?: unknown) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin.origin);
  const signed = url.pathname.startsWith("/signed/");
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: signed
      ? { "Content-Type": "application/octet-stream" }
      : { "Content-Type": "application/vnd.api+json", Authorization: "Bearer " + token },
    body: signed ? String(body) : JSON.stringify(body),
  });
  assert.equal(
    response.status,
    status,
    signed ? "signed state upload" : method + " " + url.pathname,
  );
  if (status === 201 || method === "GET")
    return ((await response.json()) as { data: { id: string; attributes: Record<string, string> } })
      .data;
  await response.body?.cancel();
}
const lineage = randomUUID();
const created = await request(
  "/api/v2/organizations/" + encodeURIComponent(org) + "/workspaces",
  "POST",
  201,
  {
    data: {
      type: "workspaces",
      attributes: { name: "fence-" + lineage, "execution-mode": "local" },
    },
  },
);
assert(created);
const path = "/api/v2/workspaces/" + created.id;
async function prepare(serial: number) {
  const body = JSON.stringify({
    version: 4,
    terraform_version: "1.17.3",
    lineage,
    serial,
    outputs: {},
    resources: [],
  });
  const md5 = createHash("md5").update(body).digest("hex");
  const pending = await request(path + "/state-versions", "POST", 201, {
    data: { type: "state-versions", attributes: { serial, lineage, md5 } },
  });
  assert(pending);
  const url = pending.attributes["hosted-state-upload-url"];
  assert(url);
  return { id: pending.id, send: (status: number) => request(url, "PUT", status, body) };
}

let locked = false;
try {
  await request(path + "/actions/lock", "POST", 200, {});
  locked = true;
  const first = await prepare(0);
  await first.send(200);
  const late = await prepare(1);
  await request(path + "/actions/unlock", "POST", 422);
  await request(path + "/actions/force-unlock", "POST", 200);
  // Same principal, same serial and still no intervening commit. Only the
  // generation distinguishes the stale capability from the new owner's.
  await request(path + "/actions/lock", "POST", 200, {});
  await late.send(409);
  assert.equal((await request(path + "/current-state-version", "GET", 200))?.id, first.id);
  const retained = await request(path + "/staged-states", "GET", 200);
  assert(Array.isArray(retained) && retained.some((v) => v.id === late.id));
  const next = await prepare(1);
  await next.send(200);
  await request(path + "/actions/unlock", "POST", 200);
  locked = false;
  await first.send(200);
  assert.equal((await request(path + "/current-state-version", "GET", 200))?.id, next.id);
  console.log("State fencing and replay passed");
} finally {
  if (locked) await request(path + "/actions/force-unlock", "POST", 200).catch(() => {});
  await request(path, "DELETE", 204);
}

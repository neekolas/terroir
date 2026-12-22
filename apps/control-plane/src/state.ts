import { installation } from "./state/install";
import {
  fail,
  json,
  run,
  workspace,
  type Ctx,
  type App,
  type Principal,
  type Row,
} from "./platform";
import { getWorkspace, workspaceResource } from "./directory";
import { requirePermission } from "./identity";
import { getRunWorkspace } from "./runs";
import { runner } from "./runner";
import { verifySigned, signedUrl } from "./signed";
import { audit } from "./events";
import { openStreamedObject } from "./artifacts";
import { advance, readRaw, project, withUpload } from "./state/stream";
import { MAX_OUTPUTS } from "./state/scan";
import { sameActor } from "./state/admission";
import { registerBackend } from "./state/backend";
import {
  asRow,
  parse,
  stateWorkspace,
  outputDigest,
  redactedDiff,
  auxiliaryKey,
} from "./state/snapshot";
import { readBounded, decode, commit, INLINE_LIMIT, jsonUpload, replay } from "./state/uploads";
import {
  access,
  canWriteState,
  refuseStateWrite,
  findVersion,
  outputRows,
  outputPage,
  currentOutputs,
  versionResponse,
  resource,
  pagination,
  pendingResource,
} from "./state/resources";

export { stageState } from "./state/backend";
export { sameActor };
export { WorkspaceDO } from "./state/actor";
export type { StateHead } from "./state/snapshot";
export { stateInfo, stateVersionResource, workspaceOutputs } from "./state/resources";

function reason(body: Row) {
  const data = asRow(body.data ?? body);
  const value = asRow(data.attributes ?? data).reason ?? "";
  if (typeof value !== "string" || value.length > 1024) fail(422, "Invalid reason");
  return value.trim();
}
async function maintenance(c: Ctx, ws: string) {
  const info = await access(c.env, ws, c.var.principal, "admin");
  await requirePermission(c, "state:write", ws);
  return info;
}
async function reconcile(c: Ctx, ws: string) {
  const actor = c.var.principal;
  const info = await maintenance(c, ws);
  if (info.bootstrap && actor.kind !== "user") fail(403, "Only an owner can reconcile bootstrap");
  const body = parse(await readBounded(c.req.raw, 8192));
  const why = reason(body);
  if (body.acknowledge !== true || !why)
    fail(422, "Acknowledge possible untracked resources and supply a reason");
  const store = workspace(c.env, ws);
  const recovery = await store.recovery();
  if (!recovery || body.receiptId !== recovery.receiptId || body.headId !== recovery.headId)
    fail(409, "Recovery checkpoint changed");
  const { receiptId, headId, runId } = recovery;
  await audit(c.env, actor, "state.reconcile-requested", ws, {
    workspaceId: ws,
    runId,
    receiptId,
    headId,
    reason: why,
  });
  if (!recovery.stopped) {
    if (!(await runner(c.env, runId, "apply").cancel(receiptId, true)))
      fail(409, "Executor stop not verified");
    if (!(await store.markStopped(receiptId))) fail(409, "Recovery checkpoint changed");
    await run(c.env, runId).markStopped(receiptId);
  }
  await maintenance(c, ws);
  if (!(await store.reconcile(receiptId, headId))) fail(409, "Recovery checkpoint changed");
  return json(await workspaceResource(c.env, ws, actor));
}
async function create(c: Ctx, ws: string) {
  if (c.env.TERROIR_INSTALL_ID && !(await installation(c.env))?.verified)
    fail(409, "Finish installation before importing state.");
  const actor = c.var.principal;
  const store = workspace(c.env, ws);
  const expectedGeneration = await store.lockGeneration();
  const info = await access(c.env, ws, actor, "state:write");
  // Terraform keeps its lock when it cannot save state. Leave the lock in place,
  // because a local apply may already have changed resources.
  if (!(await canWriteState(c.env, info, actor))) refuseStateWrite(info);
  if (!expectedGeneration) fail(409, "An exclusive workspace lock is required");
  const data = asRow(parse(await readBounded(c.req.raw, INLINE_LIMIT)).data);
  const attrs = asRow(data.attributes);
  const { serial, md5, force = false, lineage = null } = attrs;
  if (
    typeof serial !== "number" ||
    !Number.isSafeInteger(serial) ||
    serial < 0 ||
    typeof md5 !== "string" ||
    !/^[0-9a-f]{32}$/i.test(md5) ||
    typeof force !== "boolean" ||
    (lineage !== null && (typeof lineage !== "string" || lineage.length > 256))
  )
    fail(422, "Invalid state version attributes");
  const related = asRow(data.relationships ?? {}).run;
  let runId: string | null = null;
  if (related && asRow(related).data) {
    const value = asRow(asRow(related).data).id;
    if (typeof value !== "string" || (await getRunWorkspace(c.env, value)) !== ws)
      fail(422, "Invalid run");
    runId = value;
  }
  if (force) {
    await maintenance(c, ws);
    await audit(c.env, actor, "state.force-push", ws, { serial });
  }
  const projection = attrs["json-state-outputs"];
  let outputsHash: string | null = null;
  if (projection) {
    const bytes = decode(projection);
    if (bytes.length > MAX_OUTPUTS) fail(413, "Output projection too large");
    outputsHash = await outputDigest({ outputs: parse(bytes) });
  }
  const bytes = attrs.state === undefined ? null : decode(attrs.state);
  const ticket = await store.reserve({
    actor,
    expectedGeneration,
    workspaceId: ws,
    serial,
    lineage,
    md5: md5.toLowerCase(),
    force,
    receiptId: null,
    runId,
    outputsHash,
  });
  if (!ticket) fail(409, "An exclusive workspace lock is required");
  if (!bytes) return json(await pendingResource(c.env, ticket, actor), 201);
  const version = await commit(c.env, ticket, bytes);
  if (attrs["json-state"]) await jsonUpload(c.env, ws, ticket.id, { inline: attrs["json-state"] });
  return versionResponse(c, version, 201);
}

async function signedUpload(c: Ctx, id: string, aux: boolean) {
  const actor = await verifySigned(c);
  const ws = stateWorkspace(id);
  const info = await access(c.env, ws, actor, "state:write");
  const stub = workspace(c.env, ws);
  if (!(await canWriteState(c.env, info, actor))) {
    // A pending upload would keep the workspace from being unlocked.
    await stub.cancelUpload(id, actor);
    refuseStateWrite(info);
  }
  const ticket = await stub.ticket(id);
  if (ticket) {
    if (ticket.expires <= Date.now()) fail(409, "Upload expired");
    if (!sameActor(ticket.actor, actor)) fail(403, "Upload owner mismatch");
    if (ticket.force) await access(c.env, ws, actor, "admin");
  }
  if (aux) {
    if (!ticket) {
      const prior = await stub.version(ws, id);
      if (!prior || prior.failure || !sameActor(prior.actor, actor))
        fail(409, "Invalid state upload");
    }
    await jsonUpload(c.env, ws, id, c.req.raw);
  } else if (ticket) await commit(c.env, ticket, c.req.raw);
  else
    await withUpload(c.env, ws, c.req.raw, "state", async (file) =>
      replay(c.env, ws, id, actor, (await file.evidence()).sha256),
    );
  // An identical retry can acknowledge an older version. Preserve go-tfe's
  // empty success response and distinguish it from the current head.
  const headers = new Headers();
  if (!aux) headers.set("X-Terroir-State-Current", String((await stub.head())?.id === id));
  return new Response(null, { status: 200, headers });
}

async function download(
  c: Ctx,
  id: string,
  actor: Principal,
  staged: boolean,
  aux: boolean,
  signed: boolean,
) {
  const item = await findVersion(c.env, id, actor, "state:read", staged);
  const ws = item.workspaceId;
  if (staged) await access(c.env, ws, actor, "state:read");
  const key = aux ? auxiliaryKey(ws, id) : item.key;
  const path =
    "/" +
    (staged ? "staged-states" : "state-versions") +
    "/" +
    id +
    (aux ? "/download-json" : "/download");
  if (!signed) {
    await audit(c.env, actor, "state.download-granted", id, { workspaceId: ws, staged, aux });
    return new Response(null, {
      status: 307,
      headers: {
        location: await signedUrl(c.env, "GET", path, actor, 60),
        "cache-control": "no-store",
      },
    });
  }

  await audit(c.env, actor, "state.download", id, { workspaceId: ws, staged, aux });
  await access(c.env, ws, actor, staged ? "admin" : "state:read");
  const body = aux
    ? (await openStreamedObject(c.env, c.env.STATE_BUCKET, key))?.body
    : await readRaw(c.env, item);
  if (!body) fail(404, "State not found");
  return new Response(body, {
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "content-disposition": 'attachment; filename="terraform.tfstate"',
    },
  });
}

async function list(c: Ctx, ws: string, staged: boolean) {
  await access(c.env, ws, c.var.principal, "state:read");
  if (staged) await access(c.env, ws, c.var.principal, "admin");
  const page = Number(c.req.query("page[number]") ?? 1);
  const size = Number(c.req.query("page[size]") ?? 20);
  if (!Number.isSafeInteger(page) || page <= 0 || !Number.isInteger(size) || size < 1 || size > 100)
    fail(422, "Invalid pagination");
  const { items, total, markerPending, recovery } = await workspace(c.env, ws).history(
    ws,
    staged,
    page,
    size,
  );
  return json(
    items.map((v) => {
      const item = resource(c.env, v, markerPending === v.id);
      if (staged)
        Object.assign(item.attributes, {
          "output-projection-too-large": !!v.projectionTooLarge,
          adoptable:
            !v.diagnosticOnly &&
            !v.projectionTooLarge &&
            !!v.lineage &&
            (!recovery || (recovery.stopped && recovery.receiptId === v.receiptId)),
        });
      return item;
    }),
    200,
    pagination(page, size, total),
  );
}

async function restore(c: Ctx, id: string, staged: boolean) {
  const actor = c.var.principal;
  const ws = stateWorkspace(id);
  await maintenance(c, ws);
  const body = parse(await readBounded(c.req.raw, 8192));
  const why = reason(body);
  if (!why) fail(422, "A reason is required");
  const source = await findVersion(c.env, id, actor, "admin", staged);
  const stub = workspace(c.env, ws);
  const head = await stub.head();
  const expectedHeadId = head?.id ?? null;
  if (body.expectedHeadId !== expectedHeadId) fail(409, "State head changed");
  if (source.diagnosticOnly) fail(409, "This diagnostic backup cannot be adopted.");
  if (source.projectionTooLarge) fail(409, "Reduce the outputs before importing this state.");
  if (!source.lineage) fail(409, "State has no lineage. Reconcile it before import.");
  if (head && source.lineage !== head.lineage) fail(409, "State lineage differs");
  const nextSerial = Math.max(head?.maxSerial ?? 0, source.serial) + 1;
  if (!Number.isSafeInteger(nextSerial)) fail(422, "Serial overflow");
  await audit(c.env, actor, staged ? "state.adopt" : "state.rollback", source.id, {
    workspaceId: ws,
    reason: why,
    receiptId: source.receiptId,
    headId: expectedHeadId,
  });
  const ticket = await stub.reserve({
    workspaceId: ws,
    actor,
    maintenance: { expectedHeadId, adoptReceiptId: staged ? source.receiptId : null },
    md5: null,
    serial: null,
    lineage: source.lineage,
    runId: null,
    receiptId: null,
    force: false,
    outputsHash: null,
  });
  if (!ticket) fail(409, "Workspace busy or state changed");
  async function* restored() {
    yield* advance(await readRaw(c.env, source), nextSerial);
  }
  const rewritten = { originalSize: source.size, rewrite: restored() };
  return versionResponse(c, await commit(c.env, ticket, rewritten), 201);
}

export function registerState(app: App) {
  registerBackend(app);
  const workspacePath = "/api/v2/workspaces/:id";
  for (const action of ["lock", "unlock", "force-unlock"]) {
    app.post(workspacePath + "/actions/" + action, async (c) => {
      const ws = c.req.param("id")!;
      const actor = c.var.principal;
      const stub = workspace(c.env, ws);
      // Stock Terraform sends no lock ID. Pin the lock at request start for
      // that protocol. Browser approvals must pin the lock the user saw.
      const browser = new URL(c.req.url).pathname.startsWith("/api/internal/v2/");
      let generation = action === "lock" || browser ? null : await stub.lockGeneration();
      if (!(await getWorkspace(c.env, ws))) fail(404, "Workspace not found");
      const force = action === "force-unlock";
      if (force) await access(c.env, ws, actor, "admin");
      else await requirePermission(c, "lock", ws);
      if (action === "lock") {
        const bytes = await readBounded(c.req.raw, 8192);
        if (!(await stub.lock(actor, bytes.length ? reason(parse(bytes)) : "")))
          fail(409, "Workspace locked");
      } else {
        if (browser) {
          const body = parse(await readBounded(c.req.raw, 8192));
          if (typeof body.expectedLockId !== "string" || !body.expectedLockId)
            fail(422, "Review the current workspace lock before unlocking.");
          generation = body.expectedLockId;
          if (force) {
            const why = reason(body);
            if (!why) fail(422, "A reason is required");
            await audit(c.env, actor, "state.force-unlock-requested", ws, {
              workspaceId: ws,
              reason: why,
            });
          }
        }
        const result = await stub.unlock(actor, force, generation);
        if (browser && result === "conflict")
          fail(409, "The workspace lock changed. Refresh and review the current lock.");
        if (result === "pending") fail(422, "latest state version is still pending");
        if (result === "User" || result === "Team" || result === "Run")
          fail(409, "Workspace is locked by " + result);
        if (result !== "ok") fail(409, "Workspace lock cannot be released");
      }
      return json(await workspaceResource(c.env, ws, actor, browser));
    });
  }
  app.post(workspacePath + "/actions/reconcile", (c) => reconcile(c, c.req.param("id")!));
  app.post(workspacePath + "/state-versions", (c) => create(c, c.req.param("id")!));
  app.get(workspacePath + "/state-versions", (c) => list(c, c.req.param("id")!, false));
  app.get(workspacePath + "/staged-states", (c) => list(c, c.req.param("id")!, true));
  app.get("/api/v2/state-versions", async (c) => {
    const name = c.req.query("filter[workspace][name]");
    if (!name || !c.req.query("filter[organization][name]"))
      fail(422, "Workspace and organization filters required");
    if (c.req.query("filter[organization][name]") !== c.env.ORG_NAME)
      fail(404, "Organization not found");
    const ws = await c.var.db
      .prepare("SELECT id FROM workspaces WHERE name=?")
      .bind(name)
      .first<string>("id");
    if (!ws) fail(404, "Workspace not found");
    return list(c, ws, false);
  });
  app.get(workspacePath + "/current-state-version", async (c) => {
    const ws = c.req.param("id")!;
    await access(c.env, ws, c.var.principal, "state:read");
    const head = await workspace(c.env, ws).head();
    if (!head) fail(404, "State not found");
    return versionResponse(c, head);
  });
  app.get("/api/v2/state-versions/:id", async (c) => {
    const id = c.req.param("id")!,
      ws = stateWorkspace(id);
    await access(c.env, ws, c.var.principal, "state:read");
    const ticket = await workspace(c.env, ws).ticket(id);
    if (ticket && sameActor(ticket.actor, c.var.principal))
      return json(await pendingResource(c.env, ticket, c.var.principal));
    return versionResponse(c, await findVersion(c.env, id, c.var.principal, "state:read"));
  });
  app.put("/signed/:sig/state-versions/:id/upload", (c) =>
    signedUpload(c, c.req.param("id")!, false),
  );
  app.put("/signed/:sig/state-versions/:id/json-upload", (c) =>
    signedUpload(c, c.req.param("id")!, true),
  );
  for (const [family, staged, aux] of [
    ["state-versions", false, false],
    ["state-versions", false, true],
    ["staged-states", true, false],
  ] as const) {
    const path = "/" + family + "/:id/" + (aux ? "download-json" : "download");
    app.get("/api/v2" + path, (c) =>
      download(c, c.req.param("id")!, c.var.principal, staged, aux, false),
    );
    app.get("/signed/:sig" + path, async (c) =>
      download(c, c.req.param("id")!, await verifySigned(c), staged, aux, true),
    );
  }
  app.get(workspacePath + "/current-state-version-outputs", async (c) => {
    const rows = await currentOutputs(c.env, c.req.param("id")!, c.var.principal);
    return outputPage(c, rows);
  });
  app.get("/api/v2/state-versions/:id/outputs", async (c) => {
    const item = await findVersion(c.env, c.req.param("id")!, c.var.principal, "outputs");
    const rows = await outputRows(c.env, item, c.var.principal);
    return outputPage(c, rows);
  });
  app.get("/api/v2/state-version-outputs/:id", async (c) => {
    const match = /^wsout-(sv-.+)-(\d+)$/.exec(c.req.param("id")!);
    if (!match) fail(404, "Output not found");
    const item = await findVersion(c.env, match[1], c.var.principal, "outputs");
    const index = Number(match[2]);
    return json((await outputRows(c.env, item, c.var.principal, index))[index]);
  });
  app.get("/api/v2/state-versions/:id/diff", async (c) => {
    const id = c.req.param("id")!,
      from = c.req.query("from");
    if (!from || stateWorkspace(id) !== stateWorkspace(from))
      fail(422, "Select versions in one workspace");
    const load = async (version: string) => {
      const item = await findVersion(c.env, version, c.var.principal, "state:read");
      return (await project(c.env, item, "diff")).index;
    };
    return json({
      type: "state-diffs",
      id,
      attributes: redactedDiff(await load(from), await load(id)),
    });
  });
  app.post("/api/v2/state-versions/:id/actions/rollback", (c) =>
    restore(c, c.req.param("id")!, false),
  );
  app.post("/api/v2/staged-states/:id/actions/adopt", (c) => restore(c, c.req.param("id")!, true));
}

import { extractConfiguration } from "@terroir-infra/runner-port";
import { getObject, putObject } from "../artifacts";
import { audit } from "../events";
import { requirePermission } from "../identity";
import { ApiError, fail, id, json, workspace, type App, type Row } from "../platform";
import { claimUpgradeConfig, currentUpgrade, upgradeForRequest } from "../state/gate";
import { signedUrl, verifySigned } from "../signed";
import { deadline, writeConfiguration, acceptConfiguration } from "./configuration-store";
import {
  authorize,
  bool,
  configuration,
  indexReference,
  references,
  remoteWorkspace,
  sha256,
  type Configuration,
} from "./model";
import { page, pagination } from "./paging";

export function configurationResource(cv: Configuration, uploadUrl?: string) {
  const expired = !cv.digest && deadline(cv) <= Math.floor(Date.now() / 1000);
  return {
    type: "configuration-versions",
    id: cv.id,
    attributes: {
      "auto-queue-runs": cv.autoQueue,
      "upload-url": uploadUrl,
      source: "tfe-api",
      status: cv.digest ? "uploaded" : expired ? "errored" : "pending",
      error: expired ? "upload_expired" : undefined,
      "error-message": expired
        ? "Configuration upload expired. Create a new configuration version."
        : undefined,
      speculative: cv.speculative,
      provisional: cv.provisional,
      "status-timestamps": {
        "queued-at": cv.createdAt,
        "finished-at": expired ? new Date(deadline(cv) * 1000).toISOString() : cv.uploadedAt,
      },
    },
  };
}

async function readBounded(stream: ReadableStream<Uint8Array>, size: number) {
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes.subarray(0, offset);
    if (value.length > size - offset) {
      await reader.cancel();
      fail(413, "Configuration archive too large");
    }
    bytes.set(value, offset);
    offset += value.length;
  }
}
async function gunzip(bytes: Uint8Array<ArrayBuffer>) {
  const trailer = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  // bsdtar can pad a gzip stream to a full record on stdout. ISIZE ends
  // in at most two zero bytes for a non-empty tar of 512-byte blocks.
  let last = bytes.length;
  if (bytes.length % 512 === 0) while (last > 0 && bytes[last - 1] === 0) last--;
  for (let end = Math.min(bytes.length, last + 2); end >= last && end >= 18; end--) {
    const expanded = trailer.getUint32(end - 4, true);
    if (expanded > 48 * 1024 * 1024) {
      if (last === bytes.length) fail(413, "Expanded configuration too large");
      continue;
    }
    if (!expanded || expanded % 512 !== 0) continue;
    // Verify gzip checksum, trailer and actual output size before use.
    try {
      return await inflate(bytes.subarray(0, end), expanded);
    } catch (error) {
      if (end === last) throw error;
    }
  }
  fail(422, "Invalid configuration archive");
}

async function inflate(bytes: Uint8Array<ArrayBuffer>, expanded: number) {
  const decompressor = new DecompressionStream("gzip");
  const writer = decompressor.writable.getWriter();
  const [tar] = await Promise.all([
    readBounded(decompressor.readable, expanded),
    (async () => {
      for (let i = 0; i < bytes.length; i += 8192) await writer.write(bytes.subarray(i, i + 8192));
      await writer.close();
    })(),
  ]);
  if (tar.length !== expanded) fail(422, "Invalid configuration archive");
  return tar;
}

async function archive(req: Request) {
  const limit = 32 * 1024 * 1024;
  const length = Number(req.headers.get("content-length") ?? limit);
  if (!req.body || !Number.isSafeInteger(length) || length < 1 || length > limit)
    fail(413, "Invalid configuration size");
  const bytes = await readBounded(req.body, length);
  try {
    const tar = await gunzip(bytes);
    let count = 0;
    for (const _file of extractConfiguration(tar)) count++;
    if (count === 0) fail(422, "Empty configuration archive");
  } catch (error) {
    if (error instanceof ApiError) throw error;
    fail(422, "Invalid or unsafe configuration archive");
  }
  return bytes;
}

export function registerConfiguration(app: App) {
  const path = "/api/v2/workspaces/:ws/configuration-versions";
  app.post(path, async (c) => {
    const ws = c.req.param("ws");
    const attrs = (await c.req.json<{ data?: { attributes?: Row } }>()).data?.attributes ?? {};
    const speculative = bool(attrs, "speculative");
    const provisional = bool(attrs, "provisional");
    await requirePermission(c, speculative ? "plan" : "queue", ws);
    const autoQueue = bool(attrs, "auto-queue-runs", true);
    const info = await remoteWorkspace(c.env, ws);
    if (speculative && (info.bootstrap || !info.speculativeEnabled || provisional))
      fail(422, "Speculative configuration not permitted");
    const upgrade = await upgradeForRequest(c);
    if (
      upgrade &&
      (!info.bootstrap ||
        ws !== upgrade.workspaceId ||
        autoQueue ||
        !provisional ||
        !upgrade.configDigest)
    )
      fail(422, "Upgrade requires a provisional bootstrap archive without automatic queueing");

    // The immutable reservation must exist before we pin its ID. A lost response
    // can then reissue the owner's signed URL without changing the digest or TTL.
    let cv: Configuration;
    if (upgrade?.configurationId) {
      cv = await configuration(c.env, upgrade.configurationId);
      if (cv.upgradeId !== upgrade.id || cv.workspaceId !== ws || cv.creator !== upgrade.ownerId)
        fail(409, "Configuration belongs to another upgrade");
    } else {
      const cvId = id("cv") + "-" + ws;
      cv = {
        id: cvId,
        ordinal: await workspace(c.env, ws).reserveConfiguration(),
        workspaceId: ws,
        creator: c.var.principal.id,
        createdAt: new Date().toISOString(),
        speculative,
        provisional,
        autoQueue,
        configKey: "config/" + ws + "/" + cvId + ".tar.gz",
        upgradeId: upgrade?.id,
      };
      await writeConfiguration(c.env, cv);
    }
    if (upgrade) await claimUpgradeConfig(c.env, upgrade, cv.id);
    await indexReference(c.env, ws, {
      collection: "configurations",
      id: cv.id,
      ordinaryOrdinal: speculative || provisional ? null : cv.ordinal,
    });
    if (cv.digest) return json(configurationResource(cv), 201);
    // Only creation responses expose upload URLs.
    const remaining = deadline(cv) - Math.floor(Date.now() / 1000);
    if (remaining <= 0) fail(410, "Configuration upload expired");
    const url = await signedUrl(
      c.env,
      "PUT",
      "/configuration-versions/" + cv.id + "/upload",
      c.var.principal,
      remaining,
    );
    return json(configurationResource(cv, url), 201);
  });
  app.get(path, async (c) => {
    const ws = c.req.param("ws");
    await requirePermission(c, "runs:read", ws);
    const { offset, limit } = page(c);
    const { ids, total } = await references(c.env, ws, "configurations", offset, limit);
    const list = await Promise.all(
      ids.map(async (ref) => configurationResource(await configuration(c.env, ref))),
    );
    return json(list, 200, pagination(offset, limit, total));
  });
  app.get("/api/v2/configuration-versions/:cv", async (c) => {
    const cv = await configuration(c.env, c.req.param("cv"));
    await requirePermission(c, "runs:read", cv.workspaceId);
    return json(configurationResource(cv));
  });
  app.get("/api/v2/configuration-versions/:cv/download", async (c) => {
    const cv = await configuration(c.env, c.req.param("cv"));
    await requirePermission(c, "state:read", cv.workspaceId);
    if (!cv.digest) fail(404, "Configuration not uploaded");
    await audit(c.env, c.var.principal, "configuration.download", cv.id, {
      workspaceId: cv.workspaceId,
    });
    const data = await getObject(c.env, c.env.ARTIFACTS_BUCKET, cv.configKey);
    if (!data) fail(404, "Configuration unavailable");
    return new Response(new Uint8Array(data), {
      headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
    });
  });
  app.put("/signed/:sig/configuration-versions/:cv/upload", async (c) => {
    const signed = await verifySigned(c);
    const cv = await configuration(c.env, c.req.param("cv"));
    if (signed.id !== cv.creator) fail(403, "Not the configuration owner");
    const permission = cv.speculative ? "plan" : "queue";
    await authorize(c.env, signed, permission, cv.workspaceId);
    const bytes = await archive(c.req.raw);
    const digest = await sha256(bytes);
    const check = async () => {
      const actor = await verifySigned(c);
      await authorize(c.env, actor, permission, cv.workspaceId);
      const upgrade = await currentUpgrade(c.env);
      if (cv.upgradeId || upgrade) {
        if (
          !upgrade ||
          upgrade.phase !== "configuring" ||
          upgrade.id !== cv.upgradeId ||
          actor.kind !== "user" ||
          !actor.owner ||
          actor.id !== upgrade.ownerId ||
          upgrade.workspaceId !== cv.workspaceId ||
          upgrade.configurationId !== cv.id ||
          upgrade.configDigest !== digest
        )
          fail(409, "Upload does not match the active upgrade");
      }
      return actor;
    };
    await check();
    if (cv.digest && cv.digest !== digest) fail(409, "Configuration is immutable");
    if (!cv.digest) {
      try {
        await putObject(c.env, c.env.ARTIFACTS_BUCKET, cv.configKey, bytes);
      } catch (error) {
        if (error instanceof Error && error.message === "Immutable object conflict")
          fail(409, "Configuration is immutable");
        throw error;
      }
    }
    await acceptConfiguration(c.env, cv, digest, check);
    return new Response(null, { status: 200 });
  });
}

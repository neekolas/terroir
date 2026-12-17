import { streamingHash } from "@terroir-infra/crypto";
import { getObject, putObject, putStreamedObject, openStreamedObject } from "../artifacts";
import { ApiError, fail, requestLimit, workspace, type Env } from "../platform";
import { StateScan, type ScanPurpose } from "./scan";
import { type Evidence, type StateHead, encoder, outputKey, saveJson } from "./snapshot";

const BLOCK = 2 * 1024 * 1024;
type Purpose = Exclude<ScanPurpose, "diff">;
export type Source =
  | Request
  | Uint8Array
  | { originalSize: number; rewrite: AsyncIterable<Uint8Array> };

export async function discardScratch(env: Env, prefix: string) {
  // The current request ceiling might be lower than the one that produced
  // this spill. Enumerate only this upload's private prefix, including keys
  // whose object write did not finish.
  if (!/^state\/ws-[\w-]+\/scratch\/[0-9a-f-]{36}\/$/.test(prefix))
    throw Error("Invalid scratch prefix");
  for (;;) {
    const page = await env.STATE_BUCKET.list({ prefix, limit: 1000 });
    const keys = page.objects.map((object) => object.key);
    if (keys.length) await env.STATE_BUCKET.delete(keys);
    if (!page.truncated) break;
    if (!keys.length) throw Error("Incomplete scratch listing");
  }
}

async function* bodyChunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function* chunks(source: Source, max: number) {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (!(source instanceof Request)) {
    yield* source.rewrite;
    return;
  }
  const length = source.headers.get("content-length");
  if (length !== null && Number(length) > max) fail(413, "State request too large");
  let total = 0;
  if (source.body)
    for await (const value of bodyChunks(source.body)) {
      total += value.length;
      yield value;
    }
  if (length !== null && Number(length) !== total) fail(422, "Truncated state upload");
}

// The sidecar authenticates the final digest and length before R2 receives
// the immutable file. Spill only when needed, under a fresh prefix per HTTP
// request. The alarm can remove interrupted spills without touching retries.
export class Upload {
  private buffer = new Uint8Array(16384);
  private used = 0;
  private blocks = 0;
  private prefix = "";
  private writeUntil = 0;
  private size = 0;
  private sha256 = "";
  private md5 = "";
  private scan: StateScan | null;
  constructor(
    private readonly env: Env,
    private readonly ws: string,
    purpose: Purpose,
  ) {
    this.scan = new StateScan(purpose);
  }
  private async append(data: Uint8Array) {
    while (data.length) {
      if (this.used === BLOCK) {
        if (!this.prefix) {
          // Stop writing well before the actor may reap this prefix at 30 min.
          this.writeUntil = Date.now() + 15 * 60_000;
          this.prefix = await workspace(this.env, this.ws).scratch(this.ws);
        }
        if (Date.now() >= this.writeUntil) fail(408, "State upload timed out");
        await putObject(this.env, this.env.STATE_BUCKET, this.prefix + this.blocks++, this.buffer);
        this.used = 0;
      }
      const take = Math.min(BLOCK - this.used, data.length);
      if (this.used + take > this.buffer.length) {
        const next = new Uint8Array(
          Math.min(BLOCK, Math.max(this.buffer.length * 2, this.used + take)),
        );
        next.set(this.buffer);
        this.buffer = next;
      }
      this.buffer.set(data.subarray(0, take), this.used);
      this.used += take;
      data = data.subarray(take);
    }
  }
  // A projection error must not truncate an authenticated runner backup.
  // Transport and size errors still abort reception. Forget all partially
  // parsed fields, then keep hashing and encrypting the original bytes.
  private projectionFailed(error: unknown) {
    if (
      !this.scan?.canRetainEvidence ||
      !(error instanceof ApiError) ||
      (error.status !== 413 && error.status !== 422)
    )
      throw error;
    this.scan = null;
  }
  private inspect(data?: Uint8Array) {
    try {
      this.scan?.write(data);
    } catch (error) {
      this.projectionFailed(error);
    }
  }
  async receive(source: Source) {
    // A rollback reads a verified historical file. Its serial can grow by
    // up to 16 digits even after an operator has lowered the ingress limit.
    const max =
      source instanceof Request || source instanceof Uint8Array
        ? requestLimit(this.env)
        : source.originalSize + 16;
    const sha = streamingHash(),
      md5 = streamingHash("md5");
    for await (const data of chunks(source, max)) {
      this.size += data.length;
      if (this.size > max) fail(413, "State request too large");
      this.inspect(data);
      sha.update(data);
      md5.update(data);
      await this.append(data);
    }
    this.inspect();
    this.sha256 = sha.hex();
    this.md5 = md5.hex();
  }
  async evidence(): Promise<Evidence> {
    const identity = { size: this.size, md5: this.md5, sha256: this.sha256 };
    if (this.scan) {
      try {
        return { ...identity, ...(await this.scan.metadataFields()) };
      } catch (error) {
        this.projectionFailed(error);
      }
    }
    if (!this.size) fail(422, "Empty recovery file");
    // Only the digests and size are verified. Preserve the internal record
    // shape and report unverified fields as null to clients.
    return {
      ...identity,
      diagnosticOnly: true,
      serial: 0,
      lineage: "",
      terraformVersion: "",
      outputsCount: 0,
      resourceCount: 0,
    };
  }
  private async *parts() {
    for (let i = 0; i < this.blocks; i++) {
      const block = await getObject(this.env, this.env.STATE_BUCKET, this.prefix + i);
      if (!block) fail(503, "State upload interrupted");
      yield block;
    }
    yield this.buffer.subarray(0, this.used);
  }
  async saveProjection(stateId: string) {
    if (!this.scan) fail(422, "State projection unavailable");
    await saveJson(this.env, outputKey(this.ws, stateId), this.scan.outputState());
  }
  async save(key: string) {
    if (!this.blocks)
      return putObject(this.env, this.env.STATE_BUCKET, key, this.buffer.subarray(0, this.used));
    const content = { size: this.size, sha256: this.sha256 };
    await putStreamedObject(this.env, this.env.STATE_BUCKET, key, content, this.parts());
  }
  async cleanup() {
    if (this.prefix) {
      await discardScratch(this.env, this.prefix);
      await workspace(this.env, this.ws).forgetScratch(this.prefix);
    }
  }
}

export async function withUpload<T>(
  env: Env,
  ws: string,
  source: Source,
  purpose: Purpose,
  fn: (file: Upload) => Promise<T>,
) {
  const file = new Upload(env, ws, purpose);
  try {
    await file.receive(source);
    return await fn(file);
  } finally {
    // Cleanup failure does not turn a successful commit into a failed upload.
    // The durable alarm owns this exact prefix until deletion succeeds.
    await file.cleanup().catch(() => {});
  }
}

export async function readRaw(env: Env, item: StateHead) {
  const result = await openStreamedObject(env, env.STATE_BUCKET, item.key);
  if (!result || result.size !== item.size || result.sha256 !== item.sha256) {
    await result?.body.cancel();
    fail(503, "State integrity check failed");
  }
  return result.body;
}

export async function project(env: Env, item: StateHead, purpose: "state" | "diff") {
  const scan = new StateScan(purpose);
  for await (const chunk of bodyChunks(await readRaw(env, item))) scan.write(chunk);
  scan.write();
  return scan;
}

// Replace only the already validated root serial token. Any provider number
// beyond JavaScript's precision and all unknown fields retain their raw bytes.
export async function* advance(input: ReadableStream<Uint8Array>, serial: number) {
  if (!Number.isSafeInteger(serial)) fail(422, "Serial overflow");
  let depth = 0,
    inString = false,
    escape = false,
    atKey = false;
  let key = "";
  let phase: "scan" | "colon" | "number" | "digits" | "done" = "scan";
  for await (const bytes of bodyChunks(input)) {
    let offset = 0;
    for (let i = 0; i < bytes.length && phase !== "done"; i++) {
      const c = bytes[i];
      if (phase === "digits") {
        if (c >= 48 && c <= 57) {
          offset = i + 1;
          continue;
        }
        phase = "done";
        break;
      }
      if (phase === "colon") {
        if (c === 58) phase = "number";
        continue;
      }
      if (phase === "number") {
        if (c === 32 || c === 9 || c === 10 || c === 13) continue;
        if (c < 48 || c > 57) fail(422, "Invalid serial");
        if (i > offset) yield bytes.subarray(offset, i);
        yield encoder.encode(String(serial));
        phase = "digits";
        offset = i + 1;
        continue;
      }
      if (inString) {
        if (atKey && key.length < 64) key += String.fromCharCode(c);
        if (escape) escape = false;
        else if (c === 92) escape = true;
        else if (c === 34) {
          inString = false;
          if (atKey && key.length < 64 && JSON.parse(key) === "serial") phase = "colon";
          atKey = false;
        }
      } else if (c === 34) {
        inString = true;
        key = '"';
      } else if (c === 123 || c === 91) {
        depth++;
        atKey = depth === 1;
      } else if (c === 125 || c === 93) depth--;
      else if (c === 44 && depth === 1) atKey = true;
    }
    if (offset < bytes.length) yield bytes.subarray(offset);
  }
  if (phase !== "done") fail(422, "Invalid serial");
}

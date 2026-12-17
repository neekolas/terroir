import {
  decryptLocal,
  describe,
  encryptLocal,
  openObjectKey,
  openSecret as open,
  sealSecret as seal,
  sha256Hex,
  ssecKeyMd5,
  wrapObjectKey,
  type Content,
  type ObjectIdentity,
} from "@terroir/crypto";
import type { Env } from "./platform";

const onlyIf = { etagDoesNotMatch: "*" };
const suffix = ".pqkey.json";

async function seed(env: Env) {
  const binding = env.PQ_KEK_PRIV_V1;
  return typeof binding === "string" ? binding : binding.get();
}

export async function sealSecret(env: Env, context: string, plaintext: string) {
  return seal(await seed(env), context, plaintext);
}

export async function openSecret(env: Env, context: string, ciphertext: string) {
  return open(await seed(env), context, ciphertext);
}

function identity(env: Env, bucket: R2Bucket, key: string): ObjectIdentity {
  if (!key || key.endsWith(suffix)) throw new Error("Reserved object key");
  let name: string;
  if (bucket === env.STATE_BUCKET && env.STATE_BUCKET_NAME) name = env.STATE_BUCKET_NAME;
  else if (bucket === env.ARTIFACTS_BUCKET) name = "ARTIFACTS_BUCKET";
  else if (bucket === env.AUDIT_BUCKET) name = "AUDIT_BUCKET";
  else throw new Error("Unknown bucket");

  if (env.LOCAL_R2_EMULATION === "1") {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(env.APP_ORIGIN).hostname)) {
      throw new Error("Local storage is restricted to loopback");
    }
    return { bucket: name, key, mode: "local-aes-gcm" };
  }
  return { bucket: name, key, mode: "sse-c" };
}

async function readSidecar(bucket: R2Bucket, id: ObjectIdentity, root: string) {
  const obj = await bucket.get(id.key + suffix);
  if (!obj) return null;
  if (obj.size > 8192) {
    await obj.body.cancel();
    throw new Error("Oversized object envelope");
  }
  return openObjectKey(root, id, await obj.text());
}

// Publish the wrapped key first. Concurrent writers and retries after an ambiguous
// response must use the winning key, and only for the originally reserved bytes.
async function reserve(bucket: R2Bucket, id: ObjectIdentity, root: string, content: Content) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  try {
    const wrapped = await wrapObjectKey(root, id, content, key);
    if (await bucket.put(id.key + suffix, wrapped, { onlyIf })) return key.slice();
  } finally {
    key.fill(0);
  }
  const prior = await readSidecar(bucket, id, root);
  if (!prior || prior.sha256 !== content.sha256 || prior.size !== content.size) {
    prior?.ssecKey.fill(0);
    throw new Error("Immutable object conflict");
  }
  return prior.ssecKey;
}

function checkStorage(
  obj: R2Object,
  id: ObjectIdentity,
  key: Uint8Array<ArrayBuffer>,
  size: number,
) {
  if (id.mode === "sse-c" && obj.ssecKeyMd5 !== ssecKeyMd5(key)) {
    throw new Error("SSE-C verification failed");
  }
  if (obj.size !== size + (id.mode === "sse-c" ? 0 : 28)) throw new Error("Object size mismatch");
}

async function read(
  bucket: R2Bucket,
  id: ObjectIdentity,
  key: Uint8Array<ArrayBuffer>,
  content: Content,
) {
  const obj = await bucket.get(id.key, id.mode === "sse-c" ? { ssecKey: key.buffer } : {});
  if (!obj) return null;
  try {
    checkStorage(obj, id, key, content.size);
    const body = new Uint8Array(await obj.arrayBuffer());
    const bytes = id.mode === "sse-c" ? body : await decryptLocal(key, body);
    if (sha256Hex(bytes) !== content.sha256) throw new Error("Object digest mismatch");
    return bytes;
  } finally {
    if (!obj.bodyUsed) await obj.body.cancel();
  }
}

export async function putObject(
  env: Env,
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  const id = identity(env, bucket, key);
  const content = describe(bytes);
  const ssecKey = await reserve(bucket, id, await seed(env), content);
  try {
    const obj =
      id.mode === "sse-c"
        ? await bucket.put(key, bytes, { onlyIf, ssecKey: ssecKey.buffer, sha256: content.sha256 })
        : await bucket.put(key, await encryptLocal(ssecKey, bytes), { onlyIf });
    if (obj) checkStorage(obj, id, ssecKey, content.size);
    else if (!(await read(bucket, id, ssecKey, content))) throw new Error("Object write conflict");
  } finally {
    ssecKey.fill(0);
  }
}

export async function getObject(
  env: Env,
  bucket: R2Bucket,
  key: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const id = identity(env, bucket, key);
  const metadata = await readSidecar(bucket, id, await seed(env));
  if (!metadata) {
    if (await bucket.head(key)) throw new Error("Missing object envelope");
    return null;
  }
  try {
    return await read(bucket, id, metadata.ssecKey, metadata);
  } finally {
    metadata.ssecKey.fill(0);
  }
}

export async function deleteObject(env: Env, bucket: R2Bucket, key: string): Promise<void> {
  identity(env, bucket, key);
  await bucket.delete(key);
  await bucket.delete(key + suffix);
}

import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { md5 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function base64(bytes: Uint8Array): string {
  let raw = "";
  for (let start = 0; start < bytes.length; start += 8192) {
    raw += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(raw);
}

function unbase64(value: string, size?: number): Bytes {
  if (typeof value !== "string") throw new Error("Missing key material");
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  if ((size !== undefined && bytes.length !== size) || base64(bytes) !== value) {
    throw new Error("Invalid key material");
  }
  return bytes;
}

export function publicKeyForSeed(seedB64: string): Bytes {
  const seed = unbase64(seedB64, 32);
  try {
    return xwing.getPublicKey(seed);
  } finally {
    seed.fill(0);
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

// Streaming state uploads need both the authenticated SHA-256 digest and
// Terraform's legacy wire checksum without retaining the entire file.
export function streamingHash(algorithm: "sha256" | "md5" = "sha256") {
  const hash = algorithm === "sha256" ? sha256.create() : md5.create();
  return {
    update: (bytes: Uint8Array) => {
      hash.update(bytes);
    },
    hex: () => bytesToHex(hash.digest()),
  };
}

// The checksum requested by the R2 protocol, never used to authenticate content.
export function ssecKeyMd5(key: Bytes): string {
  return bytesToHex(md5(key));
}

async function aes(key: Bytes) {
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(key: Bytes, aad: Bytes, plaintext: Bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    await aes(key),
    plaintext,
  );
  return { iv, ciphertext: new Uint8Array(data) };
}

async function decrypt(key: Bytes, aad: Bytes, iv: Bytes, ciphertext: Bytes) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      await aes(key),
      ciphertext,
    ),
  );
}

const suite = { v: 1, kem: "X-Wing-MLKEM768-X25519", aead: "A256GCM", pqKekId: "v1" } as const;

interface WrappedKey {
  kemCtB64: string;
  wrapIvB64: string;
  wrappedKeyB64: string;
  macB64: string;
}

function wrappingContext(context: string, kemCtB64: string) {
  return utf8.encode(JSON.stringify(["terroir:pq-wrap", suite, context, kemCtB64]));
}

// Anyone with the public key can create a valid encapsulation. Only an authorized
// writer may authenticate a commit marker, object digest or stored secret.
async function authenticate(
  seed: Bytes,
  context: string,
  wrapped: Omit<WrappedKey, "macB64">,
  mac?: Bytes,
) {
  const macKey = hkdf(sha256, seed, undefined, utf8.encode("terroir:writer:v1"), 32);
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      macKey,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify", "sign"],
    );
    const data = utf8.encode(
      JSON.stringify([suite, context, wrapped.kemCtB64, wrapped.wrapIvB64, wrapped.wrappedKeyB64]),
    );
    if (mac) {
      if (!(await crypto.subtle.verify("HMAC", key, mac, data)))
        throw new Error("Unauthenticated key envelope");
      return mac;
    }
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  } finally {
    macKey.fill(0);
  }
}

async function wrap(seedB64: string, context: string, key: Bytes) {
  const seed = unbase64(seedB64, 32);
  try {
    const { sharedSecret, cipherText } = xwing.encapsulate(xwing.getPublicKey(seed));
    try {
      const kemCtB64 = base64(cipherText);
      const { iv, ciphertext } = await encrypt(
        sharedSecret,
        wrappingContext(context, kemCtB64),
        key,
      );
      const wrapped = { kemCtB64, wrapIvB64: base64(iv), wrappedKeyB64: base64(ciphertext) };
      return { ...suite, ...wrapped, macB64: base64(await authenticate(seed, context, wrapped)) };
    } finally {
      sharedSecret.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}

async function unwrap(
  seedB64: string,
  context: string,
  wrapped: WrappedKey & typeof suite,
): Promise<Bytes> {
  if (
    wrapped.v !== suite.v ||
    wrapped.kem !== suite.kem ||
    wrapped.aead !== suite.aead ||
    wrapped.pqKekId !== suite.pqKekId
  ) {
    throw new Error("Unsupported key envelope");
  }
  const seed = unbase64(seedB64, 32);
  try {
    await authenticate(seed, context, wrapped, unbase64(wrapped.macB64, 32));
    const sharedSecret = xwing.decapsulate(unbase64(wrapped.kemCtB64, 1120), seed);
    try {
      return await decrypt(
        sharedSecret,
        wrappingContext(context, wrapped.kemCtB64),
        unbase64(wrapped.wrapIvB64, 12),
        unbase64(wrapped.wrappedKeyB64, 48),
      );
    } finally {
      sharedSecret.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}

export async function sealSecret(
  seedB64: string,
  context: string,
  plaintext: string,
): Promise<string> {
  const binding = JSON.stringify(["secret", context]);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const bytes = utf8.encode(plaintext);
  try {
    const wrapped = await wrap(seedB64, binding, key);
    const { iv, ciphertext } = await encrypt(key, utf8.encode(binding), bytes);
    return JSON.stringify({ wrapped, iv: base64(iv), ciphertext: base64(ciphertext) });
  } finally {
    key.fill(0);
    bytes.fill(0);
  }
}

export async function openSecret(
  seedB64: string,
  context: string,
  sealed: string,
): Promise<string> {
  const binding = JSON.stringify(["secret", context]);
  const { wrapped, iv, ciphertext } = JSON.parse(sealed);
  const key = await unwrap(seedB64, binding, wrapped);
  try {
    const bytes = await decrypt(key, utf8.encode(binding), unbase64(iv, 12), unbase64(ciphertext));
    try {
      return decode.decode(bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export interface ObjectIdentity {
  bucket: string;
  key: string;
  mode: "sse-c" | "local-aes-gcm";
}

export interface Content {
  size: number;
  sha256: string;
}

export function describe(bytes: Uint8Array): Content {
  return { size: bytes.byteLength, sha256: sha256Hex(bytes) };
}

function objectContext({ bucket, key, mode }: ObjectIdentity, { size, sha256 }: Content) {
  // State paths include both the workspace and the unique state-version ID.
  if (
    !bucket ||
    !key ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !/^[a-f0-9]{64}$/.test(sha256)
  ) {
    throw new Error("Invalid object metadata");
  }
  return JSON.stringify(["object", mode, bucket, key, size, sha256]);
}

export async function wrapObjectKey(
  seedB64: string,
  identity: ObjectIdentity,
  content: Content,
  key: Bytes,
) {
  if (key.length !== 32) throw new Error("Invalid object key");
  const wrapped = await wrap(seedB64, objectContext(identity, content), key);
  return JSON.stringify({ ...identity, ...content, wrapped });
}

export async function openObjectKey(seedB64: string, identity: ObjectIdentity, sidecar: string) {
  const { bucket, key, mode, size, sha256, wrapped } = JSON.parse(sidecar);
  if (bucket !== identity.bucket || key !== identity.key || mode !== identity.mode) {
    throw new Error("Incorrect object identity");
  }
  const content: Content = { size, sha256 };
  const ssecKey = await unwrap(seedB64, objectContext(identity, content), wrapped);
  return { ssecKey, ...content };
}

// Local Miniflare does not enforce native SSE-C. Keep its byte format distinct.
const localAad = utf8.encode("terroir:local-storage:v1");
export async function encryptLocal(key: Bytes, plaintext: Uint8Array) {
  const { iv, ciphertext } = await encrypt(key, localAad, new Uint8Array(plaintext));
  const bytes = new Uint8Array(iv.length + ciphertext.length);
  bytes.set(iv);
  bytes.set(ciphertext, iv.length);
  return bytes;
}

export async function decryptLocal(key: Bytes, bytes: Bytes) {
  return decrypt(key, localAad, bytes.subarray(0, 12), bytes.subarray(12));
}

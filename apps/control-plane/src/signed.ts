import { fail, type Ctx, type Env, type Principal } from "./platform";
import { revalidate } from "./identity";

const encoder = new TextEncoder();
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function decode(value: string) {
  if (!/^[a-zA-Z0-9_-]{32,8192}$/.test(value)) fail(403, "Invalid signed URL");
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encode(bytes) !== value) fail(403, "Invalid signed URL");
  return bytes;
}

// Authenticated encryption also keeps identity and token metadata out of URLs.
// The path, method, origin and absolute deadline are authenticated. go-tfe
// replaces the query on every log read, so never put authority in that query.
async function key(env: Env) {
  if (!env.SIGNED_URL_HMAC_SECRET || env.SIGNED_URL_HMAC_SECRET.length < 32)
    throw Error("Missing signing key");
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode("terroir/transfer/v1\0" + env.SIGNED_URL_HMAC_SECRET),
  );
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
function additionalData(env: Env, method: string, path: string, deadline: number) {
  return encoder.encode(JSON.stringify([env.APP_ORIGIN, method, path, deadline]));
}

export async function signedUrl(
  env: Env,
  method: string,
  path: string,
  principal: Principal,
  ttlSeconds = 60,
) {
  // The stock client keeps a single URL from the start of a long apply.
  // Allow its 24-hour maximum plus one hour to finish reading. This exception
  // is restricted to apply logs. Every request still revalidates the caller.
  const longApply = method === "GET" && /^\/logs\/run-[\w-]+\/apply$/.test(path);
  if (
    !/^\/[a-zA-Z0-9_/-]+$/.test(path) ||
    !["GET", "PUT"].includes(method) ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > (longApply ? 25 : 3) * 3600
  )
    throw Error("Invalid transfer scope");
  const deadline = Math.floor(Date.now() / 1000) + ttlSeconds;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(env, method, path, deadline) },
    await key(env),
    encoder.encode(JSON.stringify(principal)),
  );
  const result = new Uint8Array(12 + ciphertext.byteLength);
  result.set(iv);
  result.set(new Uint8Array(ciphertext), 12);
  return env.APP_ORIGIN + "/signed/" + encode(result) + "." + deadline + path;
}

export async function verifySigned(c: Ctx): Promise<Principal> {
  const match = /^\/signed\/([A-Za-z0-9_-]+)\.(\d{10})(\/[a-zA-Z0-9_/-]+)$/.exec(
    new URL(c.req.url).pathname,
  );
  if (!match || Number(match[2]) <= Date.now() / 1000) fail(403, "Invalid or expired signed URL");
  const secret = await key(c.env);
  let principal: Principal;
  try {
    const bytes = decode(match[1]);
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.slice(0, 12),
        additionalData: additionalData(c.env, c.req.method, match[3], Number(match[2])),
      },
      secret,
      bytes.slice(12),
    );
    principal = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    fail(403, "Invalid signed URL");
  }
  const live = await revalidate(c.env, principal);
  if (!live) fail(403, "Access revoked");
  c.set("principal", live);
  return live;
}

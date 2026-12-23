import { mediaType, pageMeta } from "@terroir-infra/tfe-protocol";
import { base64url, createRemoteJWKSet, jwtVerify, decodeProtectedHeader } from "jose";
import { fail, type Ctx, type Env, type Row } from "../platform";

export const now = () => Math.floor(Date.now() / 1000);
export const secret = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
export async function hash(value: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
export async function digest(value: string) {
  return Array.from(await hash(value), (b) => b.toString(16).padStart(2, "0")).join("");
}
export function equal(left: string, right: string) {
  const encoder = new TextEncoder();
  const a = encoder.encode(left),
    b = encoder.encode(right);
  if (a.byteLength !== b.byteLength) return false;
  // The workerd extension is unavailable in the Node client harness.
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean;
  };
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
export function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(422, "Expected an object");
  return value as Row;
}
export function string(value: unknown, max = 256) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    Array.from(value).some((ch) => ch.charCodeAt(0) < 32)
  )
    fail(422, "Invalid string");
  return value;
}
export function strings(value: unknown) {
  if (!Array.isArray(value) || value.length > 128) fail(422, "Expected an array");
  return value.map((v) => string(v));
}
export async function body(c: Ctx) {
  const reader = c.req.raw.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let length = 0,
    text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 65536) {
      await reader.cancel();
      fail(413, "Request too large");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
export async function payload(c: Ctx): Promise<Row> {
  const text = await body(c);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail(400, "Expected JSON");
  }
  return object(data);
}
export function checkOrg(c: Ctx) {
  if (c.req.param("org") !== c.env.ORG_NAME) fail(404, "Organization not found");
}
export function list<T>(c: Ctx, items: T[], include?: (data: T[]) => unknown[] | undefined) {
  const page = Number(c.req.query("page[number]") ?? 1);
  const size = Number(c.req.query("page[size]") ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(size) || size < 1 || size > 1000)
    fail(400, "Invalid page");
  const data = items.slice((page - 1) * size, page * size);
  return c.json(
    {
      data,
      meta: pageMeta(page, size, items.length),
      included: include?.(data),
    },
    200,
    { "Content-Type": mediaType },
  );
}
const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
export const githubIssuer = "https://token.actions.githubusercontent.com";
// Each source has its own audience, so a sign-in for one is refused by the others.
export async function verify(env: Env, jwt: string, source: "console" | "mcp" | "github") {
  const github = source === "github";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(env.APP_ORIGIN).hostname);
  const accessDomain = env.ACCESS_TEAM_DOMAIN;
  const team =
    local && /^http:\/\/127\.0\.0\.1:\d+$/.test(accessDomain)
      ? accessDomain
      : /^[\w-]+\.cloudflareaccess\.com$/.test(accessDomain)
        ? "https://" + accessDomain
        : null;
  const issuer = github ? githubIssuer : team;
  const audience = {
    console: env.ACCESS_AUD,
    mcp: env.MCP_ACCESS_AUD === env.ACCESS_AUD ? undefined : env.MCP_ACCESS_AUD,
    github: env.APP_ORIGIN,
  }[source];
  if (!issuer || !audience || jwt.length > 32768) return null;
  const testUrl = (env as Env & { GITHUB_OIDC_JWKS_URL?: string }).GITHUB_OIDC_JWKS_URL;
  const url = github
    ? local && testUrl && /^http:\/\/127\.0\.0\.1:\d+\//.test(testUrl)
      ? testUrl
      : githubIssuer + "/.well-known/jwks"
    : issuer + "/cdn-cgi/access/certs";
  try {
    const header = decodeProtectedHeader(jwt);
    if (!header.kid || header.alg !== "RS256") return null;
    let keys = jwks.get(url);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(url), { cooldownDuration: 30000, cacheMaxAge: 300000 });
      jwks.set(url, keys);
    }
    const { payload } = await jwtVerify(jwt, keys, {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "iat", "exp"],
      clockTolerance: github ? 30 : 0,
    });
    if (!payload.sub || payload.iat! > now() + 30) return null;
    if (github && (payload.aud !== audience || !payload.jti || payload.exp! - payload.iat! > 900))
      return null;
    return payload;
  } catch {
    return null;
  }
}

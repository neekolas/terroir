import { base64url } from "jose";
import { beginCredential, finishMutation, recordDenial } from "../events";
import { limitAddress } from "../limits";
import { linkSigningSecret, fail, type App, type Ctx, type Principal } from "../platform";
import { body, digest, equal, hash, now, secret } from "./common";
import { activeUser, authenticate, db, newToken } from "./credentials";
import { authorizeCode, consumeCode } from "./lifecycle";

const client = "terraform-cli";
const headers = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
};
const installer = /^http:\/\/127\.0\.0\.1:100(?:0[0-9]|10)\/install$/;
const callback = /^http:\/\/localhost:100(?:0[0-9]|10)\/login$/;
const error = (code: string) => Response.json({ error: code }, { status: 400, headers });

function unique(params: URLSearchParams) {
  const keys = [...params.keys()];
  return new Set(keys).size === keys.length;
}
async function form(c: Ctx) {
  if (c.req.header("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    fail(400, "Expected form data");
  return new URLSearchParams(await body(c));
}
async function nonce(c: Ctx, user: Principal, expires: number) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(await linkSigningSecret(c.env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = JSON.stringify(["consent", expires, user.id, new URL(c.req.url).search]);
  return (
    expires +
    "." +
    base64url.encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(input))))
  );
}
function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// The public PKCE challenge is available both at consent and on the stored grant.
async function loginLabel(challenge: string, label: string) {
  const hex = (await digest("terroir:cli-login-label:v1:" + challenge)).toUpperCase();
  return `${label} · ${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

async function consent(c: Ctx) {
  const fields = c.req.method === "GET" ? null : await form(c);
  const user = await authenticate(c.req.raw, c.env);
  if (!user || user.kind !== "user") fail(401, "Sign in to continue");
  const params = new URL(c.req.url).searchParams;
  const challenge = params.get("code_challenge");
  const redirect = params.get("redirect_uri");
  const state = params.get("state");
  if (
    !unique(params) ||
    params.get("client_id") !== client ||
    params.get("response_type") !== "code" ||
    params.get("code_challenge_method") !== "S256" ||
    !challenge ||
    !/^[\w-]{43}$/.test(challenge) ||
    !redirect ||
    (!callback.test(redirect) && !installer.test(redirect)) ||
    !state ||
    state.length > 512
  )
    return error("invalid_request");
  const setup = installer.test(redirect);
  if (setup && !user.owner) fail(403, "Sign in as the organization owner.");
  const host = escapeHtml(new URL(c.env.APP_ORIGIN).host);
  const label = setup ? "Terroir CLI" : "Terraform CLI";
  if (!fields) {
    const csrf = await nonce(c, user, now() + 600);
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${label}</title>
<style>body{margin:12vh auto;max-width:30rem;padding:2rem;font:1rem/1.6 system-ui;color:#192d27;background:#fafaf6}h1{font-size:1.7rem;line-height:1.25}button{padding:.75rem 1.25rem;margin:.25rem;border:1px solid #376555;border-radius:.4rem;color:#20372e;background:transparent;font:inherit;cursor:pointer}button:last-child{background:#205541;color:white}button:focus-visible{outline:3px solid #228569;outline-offset:3px}</style>
<main><b>Terroir · ${escapeHtml(c.env.ORG_NAME)}</b><h1>Connect ${label}?</h1>
<p>${label} will act as <strong>${escapeHtml(user.name)}</strong> (${user.orgRole}). ${user.owner && !setup ? "This includes permission to manage team and organization tokens. " : ""}The token lasts up to ${setup ? "one hour" : "90 days"}.</p>
<p>Note the label <strong>${escapeHtml(await loginLabel(challenge, label))}</strong>. Use it to revoke this login later in <b>API tokens${user.owner ? " → Personal" : ""}</b>.</p>
<p>Permissions from Cloudflare Access groups can expire sooner. Sign in to Terroir again in your browser to refresh them.</p>
<p>This login is for <strong>${host}</strong>. Only continue if you ${setup ? `started <code>terroir</code> on this computer and it named this host` : `ran <code>terraform login ${host}</code> on this computer`}. If you gave the CLI a different host, choose <b>Cancel</b>.</p>
<p>The browser will return to <code>${redirect}</code>.</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}">
<button name="decision" value="deny">Cancel</button><button name="decision" value="allow">Authorize CLI</button></form></main></html>`,
      {
        headers: {
          ...headers,
          // no-referrer on the form makes Chromium send Origin: null for
          // the consent POST. Send only the origin, never the PKCE query.
          // The callback redirect retains no-referrer.
          "Referrer-Policy": "strict-origin",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        },
      },
    );
  }
  const csrf = fields.get("csrf") ?? "";
  const expires = Number(csrf.split(".")[0]);
  if (
    c.req.header("Origin") !== c.env.APP_ORIGIN ||
    !unique(fields) ||
    !Number.isSafeInteger(expires) ||
    expires <= now() ||
    !equal(csrf, await nonce(c, user, expires))
  )
    fail(403, "Invalid or expired consent");
  const location = new URL(redirect);
  location.searchParams.set("state", state);
  // RFC 9207. A client can check which server answered.
  location.searchParams.set("iss", c.env.APP_ORIGIN);
  if (fields.get("decision") === "allow") {
    const code = secret();
    const session = db(c.env);
    const [, granted] = await session.batch([
      session.prepare("DELETE FROM oauth_authorization_codes WHERE expires<=unixepoch()"),
      session.prepare(authorizeCode).bind(await digest(code), challenge, redirect, user.id),
    ]);
    if (!granted.results.length) fail(403, "Account is no longer active");
    location.searchParams.set("code", code);
  } else location.searchParams.set("error", "access_denied");
  return new Response(null, { status: 302, headers: { ...headers, Location: location.href } });
}

async function exchange(c: Ctx) {
  await limitAddress(c);
  const params = await form(c);
  const auth = c.req.header("Authorization");
  const clientId = params.get("client_id");
  if (!unique(params) || c.req.header("Cf-Access-Jwt-Assertion")) return error("invalid_request");
  if (
    (!auth && !clientId) ||
    (auth && auth !== "Basic " + btoa(client + ":")) ||
    (clientId !== null && clientId !== client) ||
    params.get("client_secret")
  )
    return error("invalid_client");
  const verifier = params.get("code_verifier");
  const redirect = params.get("redirect_uri");
  const code = params.get("code");
  if (
    params.get("grant_type") !== "authorization_code" ||
    !verifier ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
    !redirect ||
    (!callback.test(redirect) && !installer.test(redirect)) ||
    !code
  )
    return error("invalid_request");
  const session = db(c.env);
  const codeHash = await digest(code);
  const consume = session.prepare(consumeCode).bind(codeHash);
  const grant = await session
    .prepare("SELECT * FROM oauth_authorization_codes WHERE hash=? AND expires>unixepoch()")
    .bind(codeHash)
    .first<{ user_id: string; challenge: string; redirect_uri: string }>();
  const anonymous: Principal = { id: client, kind: "user", name: "Terraform CLI", owner: false };
  // Reserve an audit intent only for a code that this server issued.
  if (!grant) {
    await recordDenial(c.env, anonymous, "auth.cli_login_failed", client, {
      status: 400,
      reason: "invalid_grant",
    });
    return error("invalid_grant");
  }
  const user = await activeUser(c.env, grant.user_id);
  const setup = installer.test(redirect);
  const valid =
    user &&
    (!setup || user.owner) &&
    grant.redirect_uri === redirect &&
    equal(base64url.encode(await hash(verifier)), grant.challenge);
  const issued = valid
    ? await newToken(
        session,
        "user",
        user.id,
        now() + (setup ? 3600 : 90 * 86400),
        await loginLabel(grant.challenge, setup ? "Terroir CLI" : "Terraform CLI"),
        { tokens: user.owner && !setup },
        codeHash,
      )
    : null;
  const intent = await beginCredential(
    c.env,
    valid ? user : anonymous,
    "auth.cli_login_requested",
    issued?.tokenId ?? client,
  );
  if (issued) {
    const [minted] = await session.batch([issued.insert, consume]);
    if (minted.results.length) {
      await finishMutation(c.env, intent, { action: "auth.cli_login", status: 200 });
      return Response.json({ access_token: issued.token, token_type: "bearer" }, { headers });
    }
  } else {
    await consume.run();
  }
  await finishMutation(c.env, intent, {
    action: "auth.cli_login_failed",
    status: 400,
    reason: "invalid_grant",
  });
  return error("invalid_grant");
}
export function registerOAuth(app: App) {
  app.get("/oauth/authorize", consent);
  app.post("/oauth/authorize", consent);
  app.post("/oauth/token", exchange);
}

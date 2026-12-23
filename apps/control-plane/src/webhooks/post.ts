import type { WebhookSendOutcome } from "@modelcontextprotocol/server/ext/events";
import type { Env } from "../platform";
import { webhookHost } from "./address";
import { send } from "./fetch";

const timeoutMs = 5000;
const answerLength = 4096;

// An internal call that never answers would hold a webhook forever.
export async function within<T>(work: Promise<T>, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("No answer", "TimeoutError")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// The host, if an admin listed exactly this one. Read again for every request.
export async function listedHost(env: Env, url: string) {
  const host = webhookHost(url);
  if (!host || host === new URL(env.APP_ORIGIN).host) return null;
  return env.DB.withSession("first-primary")
    .prepare("SELECT host FROM agent_webhook_hosts WHERE host=?")
    .bind(host)
    .first<string>("host");
}
export async function anyListedHost(env: Env) {
  const row = env.DB.withSession("first-primary").prepare("SELECT 1 FROM agent_webhook_hosts");
  return !!(await row.first());
}

// A receiver only has to repeat a short code, so do not read more than that.
async function start({ body }: Response) {
  let text = "";
  if (!body) return text;
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  while (text.length < answerLength) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += value;
  }
  await reader.cancel();
  return text.slice(0, answerLength);
}

// Every request to a webhook goes through here, and no setting relaxes it.
// Cloudflare refuses a host that resolves to a private address. The flag sends
// a call to this Cloudflare zone through Access, like a call from outside.
export async function post(
  env: Env,
  url: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  readAnswer = true,
): Promise<WebhookSendOutcome> {
  if (!Cloudflare.compatibilityFlags.global_fetch_strictly_public)
    throw new Error("Webhooks need global_fetch_strictly_public");
  if (!(await within(listedHost(env, url)))) return { error: "connection_refused" };
  try {
    const response = await send(new URL(url).href, {
      method: "POST",
      headers: { ...headers, "User-Agent": "Terroir" },
      body,
      // A redirect counts as a failure. Its target was not checked.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { status } = response;
    // Cloudflare answers this itself if it cannot or will not connect.
    if (status === 530) return { error: "connection_refused" };
    if (readAnswer) return { status, body: await start(response) };
    void response.body?.cancel().catch(() => {});
    return { status, body: "" };
  } catch (e) {
    return { error: (e as Error).name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
}

// Standard Webhooks: whsec_ and the base64 of the key.
export async function sign(secret: string, id: string, at: number, body: string) {
  const raw = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const content = new TextEncoder().encode(`${id}.${at}.${body}`);
  const signature = await crypto.subtle.sign("HMAC", key, content);
  return "v1," + btoa(String.fromCharCode(...new Uint8Array(signature)));
}

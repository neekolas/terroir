import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import type { App, Env } from "../platform";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("./credentials", async (load) => ({
  ...(await load<object>()),
  authenticate: async () => ({
    id: "user-1",
    kind: "user",
    name: "Ada",
    owner: true,
    orgRole: "owner",
  }),
}));
const { registerOAuth } = await import("./oauth");

// Member or owner signing in from a terminal. Another server can forward its
// login here, so the page and the reply must both say which server this is.
test("a CLI login names the server that it is for", async () => {
  const origin = "https://tf.example.org";
  const env = {
    APP_ORIGIN: origin,
    ORG_NAME: "acme",
    SIGNED_URL_HMAC_SECRET: "s".repeat(32),
  } as unknown as Env;
  const app = new Hono() as unknown as App;
  registerOAuth(app);
  for (const [redirect, text] of [
    ["http://localhost:10000/login", "<code>terraform login tf.example.org</code>"],
    ["http://127.0.0.1:10000/install", "<strong>tf.example.org</strong>"],
  ]) {
    const path =
      "/oauth/authorize?" +
      new URLSearchParams({
        client_id: "terraform-cli",
        response_type: "code",
        code_challenge_method: "S256",
        code_challenge: "c".repeat(43),
        redirect_uri: redirect,
        state: "state",
      });
    const html = await (await app.request(path, {}, env)).text();
    expect(html).toContain(text);
    const reply = await app.request(
      path,
      {
        method: "POST",
        headers: { Origin: origin },
        body: new URLSearchParams({
          csrf: html.match(/name="csrf" value="([^"]+)"/)![1],
          decision: "deny",
        }),
      },
      env,
    );
    expect(new URL(reply.headers.get("Location")!).searchParams.get("iss")).toBe(origin);
  }
});

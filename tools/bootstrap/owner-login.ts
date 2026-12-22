import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Halt } from "./probes.ts";
import { ensure, type Connection } from "./upgrade-api.ts";

export type Owner = Omit<Connection, "workspaceId">;

export const interactiveOwner = () =>
  Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.argv.includes("--json"));

export function openBrowser(url: string) {
  // These are public URLs or PKCE challenges. Never open a signed URL or
  // pass the operator's vault or deployment environment to the browser.
  console.error(url);
  const command = process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const { HOME, DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR, WAYLAND_DISPLAY, PATH } = process.env;
  execFile(
    command,
    [url],
    {
      env: { HOME, DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR, WAYLAND_DISPLAY, PATH },
      timeout: 10000,
    },
    () => {
      // The printed link is also usable if no browser handler is installed.
    },
  ).unref();
}

export async function browserToken(origin: string) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  let resolve!: (code: string) => void;
  let reject!: (error: Halt) => void;
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  let redirect = "";
  const server = createServer((req, res) => {
    if (!redirect || !req.url?.startsWith("/install?")) {
      res.writeHead(400).end();
      return;
    }
    const url = new URL(req.url, redirect);
    const q = url.searchParams;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const callback = new URL(redirect);
    if (
      req.method !== "GET" ||
      req.headers.host !== callback.host ||
      url.origin !== callback.origin ||
      url.pathname !== callback.pathname ||
      q.getAll("state").length !== 1 ||
      q.get("state") !== state
    ) {
      res.writeHead(400).end();
      return;
    }
    const code = q.get("code");
    if (q.has("error") || q.getAll("code").length !== 1 || !code) {
      res.end("Login canceled. Return to your terminal.");
      reject(new Halt("Owner login canceled. Run the command again to sign in."));
      return;
    }
    // RFC 9207. Another server can forward this login to the real one. Send the
    // code only to the server that issued it.
    const issuer = q.getAll("iss");
    if (issuer.length !== 1 || issuer[0] !== origin) {
      res.end("Login stopped. Return to your terminal.");
      reject(
        new Halt(
          issuer.length
            ? "A different server answered this login. Check hostname in terroir.json before signing in again."
            : "The server did not identify itself in this login. Check hostname in terroir.json. If it is right, the installation may run a release without this check. Then supply TERROIR_OWNER_TOKEN, and set TERROIR_OWNER_HOST to the address you normally open, not to the value in the file.",
        ),
      );
      return;
    }
    res.end("Return to your terminal to continue the Terroir setup.");
    resolve(code);
  });
  const timer = setTimeout(() => reject(new Halt("Owner login timed out. Sign in again.")), 300000);
  try {
    for (let port = 10000; port <= 10010; port++) {
      const listening = await new Promise<boolean>((done) => {
        const onError = () => done(false);
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", onError);
          done(true);
        });
      });
      if (listening) {
        redirect = "http://127.0.0.1:" + port + "/install";
        break;
      }
    }
    ensure(redirect, "Free a local login port between 10000 and 10010. Then sign in again.");
    const client = { client_id: "terraform-cli", redirect_uri: redirect };
    const params = new URLSearchParams({
      ...client,
      response_type: "code",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    console.error(
      "Sign in to " + new URL(origin).host + " through Access as the organization owner.",
    );
    openBrowser(origin + "/oauth/authorize?" + params);
    const code = await promise;
    const response = await fetch(origin + "/oauth/token", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      body: new URLSearchParams({
        ...client,
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
      }),
    }).catch(() => null);
    ensure(response?.ok, "Could not complete owner login. Check the hostname and sign in again.");
    return (await response.json<{ access_token: string }>()).access_token;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

export async function ownerConnection(origin: string): Promise<Owner> {
  ensure(
    /^https:\/\/[a-z0-9.-]+$/.test(origin) && new URL(origin).origin === origin,
    "Expected an HTTPS installation hostname.",
  );
  const supplied = process.env.TERROIR_OWNER_TOKEN;
  if (supplied !== undefined) {
    // An agent may be running against a checkout from another trust boundary.
    ensure(
      process.env.TERROIR_OWNER_HOST === new URL(origin).hostname,
      "Set TERROIR_OWNER_HOST independently to the approved installation hostname.",
    );
  } else {
    ensure(
      interactiveOwner(),
      "Sign in from an interactive terminal or inject a temporary TERROIR_OWNER_TOKEN and the approved TERROIR_OWNER_HOST through the agent environment.",
    );
  }
  const token = supplied ?? (await browserToken(origin));
  ensure(
    typeof token === "string" && /^tfc_u_[\w-]+\.[\w-]+$/.test(token),
    "Expected an owner user token. Sign in again.",
  );
  return {
    origin,
    request(path, init) {
      ensure(
        path.startsWith("/api/") && new URL(path, origin).origin === origin,
        "Unrecognized owner API route.",
      );
      const headers = new Headers(init?.headers);
      headers.set("Authorization", "Bearer " + token);
      return fetch(origin + path, {
        signal: AbortSignal.timeout(30000),
        ...init,
        headers,
        redirect: "manual",
      });
    },
  };
}

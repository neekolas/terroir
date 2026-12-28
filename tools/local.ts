// One ephemeral stack per checkout. Never install a root CA or trust a remote
// identity provider here. Use only with local, trusted Terraform configurations.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign, createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as https } from "node:https";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

const ip = "127.0.0.1";
const tmp = process.env.TERROIR_TMP;
const port = Number(process.env.TERROIR_API_PORT);
if (!tmp || !process.env.TERROIR_LANE || !Number.isInteger(port) || port < 21001 || port > 22000)
  throw Error("Start with node tools/lane.ts node tools/local.ts");

const tls = Number(process.env.TERROIR_TLS_PORT);
const host = ip + ":" + tls;
const origin = "https://" + host;
const org = "terroir";
const issuer = "http://" + ip + ":" + process.env.TERROIR_WEB_PORT;
const email = "owner@localhost.test";
const audience = "terroir-local";
const agentAudience = "terroir-local-agents";
const random = () => randomBytes(32).toString("base64url");
const epoch = () => Math.floor(Date.now() / 1000);
const root = resolve("apps/control-plane");
const cf = resolve("node_modules/.bin/cf");
const boot = "tfc_boot_" + random();
const seed = randomBytes(32).toString("base64");
const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = {
  ...access.publicKey.export({ format: "jwk" }),
  alg: "RS256",
  kid: "local",
  use: "sig",
};
function jwt(aud = audience) {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input =
    part({ kid: key.kid, alg: key.alg, typ: "JWT" }) +
    "." +
    part({
      sub: "local-owner",
      email,
      iss: issuer,
      aud,
      iat: epoch(),
      exp: epoch() + 7200,
    });
  return input + "." + sign("sha256", Buffer.from(input), access.privateKey).toString("base64url");
}
const auth = createServer((req, res) => {
  if (req.url !== "/cdn-cgi/access/certs") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [key] }));
});
const cert = join(tmp, "leaf.pem"),
  privateKey = join(tmp, "key.pem");
const ca = join(execFileSync("mkcert", ["-CAROOT"], { encoding: "utf8" }).trim(), "rootCA.pem");
if (!existsSync(ca)) throw Error("Configure mkcert for the local HTTPS harness first.");
execFileSync("mkcert", ["-cert-file", cert, "-key-file", privateKey, ip], { stdio: "ignore" });
setDefaultCACertificates([...getCACertificates("default"), readFileSync(ca, "utf8")]);
const base = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: tmp,
  TERROIR_TMP: tmp,
  APP_ORIGIN: origin,
  TERROIR_ORG: org,
  TERROIR_LANE: process.env.TERROIR_LANE,
  TERROIR_TLS_PORT: String(tls),
  TERROIR_API_PORT: String(port),
  NODE_EXTRA_CA_CERTS: ca,
  SSL_CERT_FILE: ca,
};
const local = {
  LOCAL_RUNNER_ORIGIN: "http://" + ip + ":" + process.env.TERROIR_GATEWAY_PORT,
  LOCAL_RUNNER_SECRET: random(),
};
const worker = {
  ...base,
  ...local,
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  WORKER_NAME: process.env.TERROIR_LANE,
  MAX_BODY_BYTES: process.env.TERROIR_TEST_MAX_BODY_BYTES,
  TERROIR_INSPECTOR_PORT: process.env.TERROIR_INSPECTOR_PORT,
  TERROIR_MOCK_PORT: process.env.TERROIR_MOCK_PORT,
  D1_DATABASE_ID: "00000000-0000-4000-8000-000000000001",
  ACCESS_TEAM_DOMAIN: issuer,
  // Do not inherit another lane's mock identity provider. Only a test driver
  // can opt into mock GitHub signing keys. The Access fixture returns 404.
  GITHUB_OIDC_JWKS_URL:
    process.argv[2] && process.env.TERROIR_TEST_GITHUB === "1"
      ? "http://" + ip + ":" + process.env.TERROIR_MOCK_PORT + "/github"
      : issuer + "/github",
  ACCESS_AUD: audience,
  MCP_ACCESS_AUD: agentAudience,
  OWNER_EMAIL: email,
  ORG_NAME: org,
  PQ_KEK_PRIV_V1: seed,
  SIGNED_URL_HMAC_SECRET: random(),
  BOOTSTRAP_TOKEN_HASH: createHash("sha256").update(boot).digest("hex"),
  BOOTSTRAP_TOKEN_EXPIRES_AT: String(epoch() + 7200),
};
const cookie = random();
const cookieName = "__Host-terroir-" + tls;
const cookieValue = cookieName + "=" + cookie;
const login = "/local-login/" + random();
const browser = !process.argv[2];
function authorized(value?: string) {
  return value?.split(/;\s*/).includes(cookieValue);
}
const relay = https({ cert: readFileSync(cert), key: readFileSync(privateKey) }, (req, res) => {
  if (req.headers.host !== host) return res.writeHead(421).end();
  if (req.url === login) {
    return res
      .writeHead(303, {
        "Set-Cookie": cookieValue + "; Secure; HttpOnly; SameSite=Strict; Path=/",
        "Referrer-Policy": "no-referrer",
        Location: "/",
      })
      .end();
  }
  const headers = { ...req.headers };
  if (
    authorized(headers.cookie) &&
    /^\/(api\/internal|oauth\/authorize)(\/|$|\?)/.test(req.url ?? "")
  )
    headers["cf-access-jwt-assertion"] = jwt();
  const upstream = request(
    { hostname: ip, port, path: req.url, method: req.method, headers },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    },
  );
  upstream.on("error", () => res.destroy());
  // An agent ends an event stream by closing its connection.
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
});
relay.on("upgrade", (req, socket, head) => {
  if (
    req.headers.host !== host ||
    !/^\/ws\/(?:org|runs\/run-[A-Za-z0-9_-]+\/(?:plan|apply)\?offset=\d+)$/.test(req.url ?? "") ||
    req.headers.origin !== origin
  )
    return socket.destroy();
  if (authorized(req.headers.cookie)) req.headers["cf-access-jwt-assertion"] = jwt();
  const upstream = connect(port, ip, () => {
    upstream.write(
      "GET " +
        req.url +
        " HTTP/1.1\r\n" +
        Object.entries(req.headers)
          .map(([k, v]) => k + ": " + v + "\r\n")
          .join("") +
        "\r\n",
    );
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let stopSignal: NodeJS.Signals | undefined;
const shutdown = new AbortController();
const onSignal = (signal: NodeJS.Signals) => {
  if (stopSignal) return;
  stopSignal = signal;
  shutdown.abort(signal);
};
for (const signal of signals) process.on(signal, onSignal);
const children = new Map<ChildProcess, Promise<void>>();
function launch(file: string, args: string[], env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  const child = spawn(file, args, { cwd, env, stdio: "inherit" });
  const done = new Promise<void>((finish) => {
    const clear = () => {
      children.delete(child);
      finish();
    };
    child.once("close", clear);
    child.once("error", clear);
  });
  children.set(child, done);
  return child;
}
function runSync(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
) {
  try {
    execFileSync(file, args, { ...options, stdio: "inherit" });
    return true;
  } catch (error) {
    const signal = (error as { signal?: NodeJS.Signals | null }).signal;
    if (stopSignal || signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP") {
      stopSignal ??= signal ?? "SIGINT";
      shutdown.abort(stopSignal);
      return false;
    }
    throw error;
  }
}
async function ready(url: string, child: ChildProcess) {
  for (let i = 0; i < 240; i++) {
    if (stopSignal) return;
    if (!children.has(child)) break;
    const response = await fetch(url, {
      signal: AbortSignal.any([AbortSignal.timeout(2000), shutdown.signal]),
    }).catch(() => null);
    if (response?.status === 204) return;
    if (stopSignal) return;
    await sleep(125, undefined, { signal: shutdown.signal }).catch(() => {});
  }
  if (stopSignal) return;
  throw Error("Failed to start " + url);
}
async function run() {
  if (browser && !runSync("pnpm", ["--filter", "@terroir-infra/web", "build"])) return;
  if (
    !runSync(
      cf,
      [
        "d1",
        "migrations",
        "apply",
        worker.D1_DATABASE_ID,
        "--mode",
        "development",
        "--local",
        "--dir",
        "migrations",
        "--persist-to",
        tmp + "/state",
      ],
      { env: worker, cwd: root },
    )
  )
    return;
  auth.listen(Number(process.env.TERROIR_WEB_PORT), ip);
  relay.listen(tls, ip);
  await Promise.all([once(auth, "listening"), once(relay, "listening")]);
  if (stopSignal) return;
  const runner = launch(process.execPath, ["containers/tf-runner/src/main.ts"], {
    ...base,
    ...local,
    HOME: tmp,
    LOCAL_TERRAFORM_PATH: execFileSync("which", ["terraform"], { encoding: "utf8" }).trim(),
  });
  const api = launch(
    cf,
    ["dev", "--mode", "development", "--", "--host", ip, "--port", String(port), "--strictPort"],
    worker,
    root,
  );
  await Promise.all([
    ready(local.LOCAL_RUNNER_ORIGIN + "/health", runner),
    ready(origin + "/api/v2/ping", api),
  ]);
  if (stopSignal) return;
  const assertion = jwt();
  async function internal<T>(path: string, payload?: unknown) {
    const response = await fetch(origin + "/api/internal/" + path, {
      method: payload ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Cf-Access-Jwt-Assertion": assertion,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: shutdown.signal,
    });
    if (!response.ok) throw Error(path + " returned " + response.status);
    return (await response.json()) as T;
  }
  const session = await internal<{ principal: { owner: boolean; id: string } }>("session").catch(
    (error) => {
      if (stopSignal) return undefined;
      throw error;
    },
  );
  if (!session || stopSignal) return;
  if (!session.principal.owner) throw Error("Local owner could not be established");
  if (browser) {
    console.log("Temporary local owner sign-in (trusted code only)\n" + origin + login);
    if (api.exitCode === null && api.signalCode === null) {
      const [code] = (await once(api, "exit", { signal: shutdown.signal }).catch(() => [0])) as [
        number | null,
      ];
      if (!stopSignal) process.exitCode = code ?? 1;
    } else if (!stopSignal) {
      process.exitCode = api.exitCode ?? 1;
    }
    return;
  }
  const [command, ...args] = process.argv.slice(2);
  const token = await internal<{ data: { attributes: { token: string } } }>(
    "v2/users/" + session.principal.id + "/authentication-tokens",
    {
      data: {
        type: "authentication-tokens",
        attributes: { description: "Local checks", "manage-tokens": true },
      },
    },
  ).catch((error) => {
    if (stopSignal) return undefined;
    throw error;
  });
  if (!token || stopSignal) return;
  const child = launch(command, args, {
    ...base,
    TERROIR_MOCK_PORT: process.env.TERROIR_MOCK_PORT,
    TERROIR_ACCESS_JWT: assertion,
    TERROIR_AGENT_JWT: jwt(agentAudience),
    TERROIR_LOCAL_LOGIN: origin + login,
    TERROIR_TOKEN: token.data.attributes.token,
    TERROIR_BOOT_TOKEN: boot,
  });
  const [code] = (await once(child, "exit", { signal: shutdown.signal }).catch(() => [null])) as [
    number | null,
  ];
  if (!stopSignal) process.exitCode = code ?? 1;
}
try {
  await run();
  if (stopSignal && !browser) {
    process.exitCode ||= stopSignal === "SIGINT" ? 130 : stopSignal === "SIGTERM" ? 143 : 129;
  }
} finally {
  relay.closeAllConnections();
  relay.close();
  auth.closeAllConnections();
  auth.close();
  // When stopped by a process-group signal (e.g. Ctrl+C via lane.ts), children
  // already received that signal. Sending a second signal to `cf dev` causes it
  // to escalate immediately to SIGKILL and race with Vite's shutdown on macOS.
  if (!stopSignal) {
    for (const child of children.keys()) child.kill("SIGTERM");
  }
  if (children.size) {
    const timer = new AbortController();
    await Promise.race([
      Promise.allSettled(children.values()),
      sleep(4000, undefined, { signal: timer.signal }).catch(() => {}),
    ]);
    timer.abort();
  }
  for (const signal of signals) process.off(signal, onSignal);
}

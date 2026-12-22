import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import {
  phaseTimeoutMs,
  type PhaseCommand,
  type PhaseResult,
} from "../../../packages/runner-port/src/index.ts";
import { phase } from "./phase.ts";

const {
  LOCAL_RUNNER_ORIGIN: local,
  LOCAL_RUNNER_SECRET: secret,
  LOCAL_TERRAFORM_PATH: terraform,
  TERROIR_TMP: tmp,
} = process.env;
if (!local && process.env.TERROIR_CONTAINER !== "1")
  throw new Error("Local execution requires a loopback runner configuration");
if (!local && process.getuid!() !== 0)
  throw new Error("The runner must start as root to run Terraform as another user");
if (
  local &&
  (!/^http:\/\/127\.0\.0\.1:\d+$/.test(local) ||
    !secret ||
    secret.length < 32 ||
    !tmp ||
    !isAbsolute(tmp) ||
    !terraform ||
    !isAbsolute(terraform))
)
  throw new Error("Unsafe local daemon configuration");

type Attempt =
  | {
      status: "running" | "stopping";
      interrupt: AbortController;
      force: AbortController;
      done: Promise<void>;
    }
  | { status: "stopped" }
  | { status: "finished"; result: PhaseResult };

const attempts = new Map<string, Attempt>();

async function stop(id: string, reason: "cancel" | "force" | "deadline") {
  const current = attempts.get(id);
  if (!current) {
    // A delayed execute must not start after cancel has acknowledged a stop.
    attempts.set(id, { status: "stopped" });
    return;
  }
  if (current.status === "running" || current.status === "stopping") {
    current.status = "stopping";
    // The first interrupt starts one drain. A later force must still reach
    // the process or recovery upload, even if earlier callers disconnected.
    if (reason === "force") current.force.abort(reason);
    current.interrupt.abort(reason);
    await current.done;
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.method === "GET" && req.url === "/health") return res.writeHead(204).end();
  if (local) {
    const actual = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer " + secret);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return res.writeHead(401).end();
  }
  const id = /^\/(?:result|cancel)\/([\w-]+)$/.exec(req.url ?? "")?.[1];
  if (id && req.method === "GET" && req.url === "/result/" + id) {
    const attempt = attempts.get(id);
    if (!attempt) return res.writeHead(404).end();
    if (attempt.status === "stopped") return res.writeHead(410).end();
    if (attempt.status !== "finished") return res.writeHead(202).end();
    return res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(attempt.result));
  }
  if (req.method !== "POST") return res.writeHead(405).end();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8 * 1024 * 1024) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (id && req.url === "/cancel/" + id) {
    await stop(id, body.force ? "force" : "cancel");
    return res.writeHead(204).end();
  }
  if (req.url !== "/execute") return res.writeHead(404).end();
  const command: PhaseCommand = body;
  const { receiptId, origin } = command;
  if (
    !/^[\w-]+$/.test(receiptId) ||
    (local
      ? !/^https?:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)
      : new URL(origin).origin !== origin || !origin.startsWith("https://"))
  )
    return res.writeHead(400).end();
  const existing = attempts.get(receiptId);
  if (existing)
    return res
      .writeHead(existing.status === "stopping" || existing.status === "stopped" ? 409 : 202)
      .end();
  // A production VM is disposable. It cannot run a second command even if
  // Terraform code itself reaches this private port.
  if (!local && attempts.size) return res.writeHead(409).end();
  const duration = phaseTimeoutMs(command);
  const interrupt = new AbortController();
  const force = new AbortController();
  const timeout = setTimeout(
    () => void stop(receiptId, "deadline").catch(() => process.exit(1)),
    duration,
  );
  // Allow 45 s for Terraform, then 10 s more for a final upload and 5 s
  // for cleanup. The control plane may force earlier on its own clock.
  const cutoff = setTimeout(() => force.abort("deadline"), duration + 55_000);
  const done = phase(command, interrupt.signal, force.signal)
    .then((result) => {
      const canceled = interrupt.signal.reason === "cancel" || force.signal.reason === "force";
      attempts.set(receiptId, canceled ? { status: "stopped" } : { status: "finished", result });
    })
    .finally(() => {
      clearTimeout(timeout);
      clearTimeout(cutoff);
    });
  attempts.set(receiptId, { status: "running", interrupt, force, done });
  done.catch(() => process.exit(1));
  return res.writeHead(202).end();
}

const server = createServer((req, res) => {
  handle(req, res).catch(() => res.writeHead(400).end());
});
server.listen(local ? Number(new URL(local).port) : 8080, local ? "127.0.0.1" : "0.0.0.0");
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, async () => {
    server.close();
    server.closeAllConnections();
    await Promise.allSettled(Array.from(attempts.keys(), (id) => stop(id, "force")));
    process.exit(0);
  });

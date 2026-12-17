import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import type { PhaseCommand, PhaseResult } from "../../../packages/runner-port/src/index.ts";
import { phase } from "./phase.ts";

const {
  LOCAL_RUNNER_ORIGIN: local,
  LOCAL_RUNNER_SECRET: secret,
  LOCAL_TERRAFORM_PATH: terraform,
  TERROIR_TMP: tmp,
} = process.env;
if (!local && process.env.TERROIR_CONTAINER !== "1")
  throw new Error("Local execution requires a loopback runner configuration");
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

interface Attempt {
  controller: AbortController;
  done?: Promise<void>;
  result?: PhaseResult;
  canceled?: boolean;
}
const attempts = new Map<string, Attempt>();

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
    if (!attempt.result) return res.writeHead(202).end();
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
    const attempt: Attempt = attempts.get(id) ?? { controller: new AbortController() };
    attempts.set(id, attempt);
    attempt.canceled = true;
    attempt.controller.abort(body.force ? "force" : "cancel");
    await attempt.done;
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
  if (existing) return res.writeHead(existing.canceled ? 409 : 202).end();
  // A production VM is disposable. It cannot run a second command even if
  // Terraform code itself reaches this private port.
  if (!local && attempts.size) return res.writeHead(409).end();
  const attempt: Attempt = { controller: new AbortController() };
  attempts.set(receiptId, attempt);
  const timeout = setTimeout(
    () => attempt.controller.abort("deadline"),
    (command.phase === "plan" ? 60 : 120) * 60_000,
  );
  attempt.done = phase(command, attempt.controller.signal)
    .then((result) => {
      attempt.result = result;
    })
    .finally(() => clearTimeout(timeout));
  attempt.done.catch(() => process.exit(1));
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
    for (const attempt of attempts.values()) attempt.controller.abort("force");
    await Promise.allSettled(Array.from(attempts.values(), (attempt) => attempt.done));
    process.exit(0);
  });

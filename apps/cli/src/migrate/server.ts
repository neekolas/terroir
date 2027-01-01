import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import { MigrationError } from "./model.ts";

interface Options {
  page: string;
  script: string;
  css: string;
  demo: boolean;
  handle: (action: string, payload: unknown) => Promise<unknown>;
}

const limit = 1024 * 1024;
const idle = 30 * 60_000;
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

function reject(res: ServerResponse, status: number, error: string) {
  res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  res.end(JSON.stringify({ error }));
}

async function payload(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const tooLarge = () => reject(res, 413, "Request exceeds 1 MiB.");
  if (Number(req.headers["content-length"]) > limit) return tooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    // Leave the socket open long enough to send the error on a chunked request.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > limit) return tooLarge();
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    reject(res, 400, "Invalid JSON request.");
  }
}

export async function serve(options: Options) {
  const session = options.demo ? "demo" : randomBytes(32).toString("base64url");
  const files = new Map([
    ["/", ["text/html", options.page]],
    ["/app.js", ["text/javascript", options.script]],
    ["/style.css", ["text/css", options.css]],
  ]);
  let host: string;
  let timer: ReturnType<typeof setTimeout>;
  let active = 0;
  let closing = false;
  let closed = false;
  let resolve!: () => void;
  const done = new Promise<void>((finish) => {
    resolve = finish;
  });

  // A browser disconnect can close the last socket while an import is still writing.
  // Wait for both the handler and its response before releasing the CLI.
  function settle() {
    if (active) return;
    if (closed) resolve();
    else if (closing) server.closeAllConnections();
    else timer = setTimeout(close, idle);
  }
  function close() {
    if (closing) return;
    closing = true;
    clearTimeout(timer);
    server.close(() => {
      closed = true;
      settle();
    });
    settle();
  }

  async function request(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", policy);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    if (closing) return reject(res, 503, "Migration session closed.");
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host)
      return reject(res, 403, "Invalid host.");
    const path = req.url ?? "";
    const file = files.get(path);
    if (req.method === "GET" && file) {
      res.writeHead(200, { "Content-Type": file[0] + "; charset=utf-8" });
      res.end(file[1]);
      return;
    }
    const action = /^\/api\/([a-zA-Z][a-zA-Z0-9_-]{0,63})$/.exec(path)?.[1];
    if (req.method !== "POST" || !action) return reject(res, 404, "Unknown route.");
    if (req.headers.origin !== "http://" + host || req.headers["x-terroir-session"] !== session)
      return reject(res, 403, "Invalid migration session.");
    if (
      req.headersDistinct["content-type"]?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        req.headers["content-type"] ?? "",
      ) ||
      req.headers["content-encoding"] !== undefined
    )
      return reject(res, 415, "Send JSON.");

    const body = await payload(req, res);
    if (body === undefined || closing || res.destroyed) return;
    active++;
    clearTimeout(timer);
    try {
      const data = await options.handle(action, body);
      const json = JSON.stringify(data ?? null);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(json);
    } catch (error) {
      if (error instanceof MigrationError) reject(res, 400, error.message);
      else reject(res, 500, "Migration request failed.");
    } finally {
      if (!res.destroyed) {
        res.setTimeout(15_000, () => res.destroy());
        await finished(res, { cleanup: true }).catch(() => {});
      }
      active--;
      settle();
    }
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
    request(req, res).catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new MigrationError("Cannot start migration on this computer.");
  }
  host = "127.0.0.1:" + address.port;
  settle();
  return { url: "http://" + host + "/#" + session, close, done };
}

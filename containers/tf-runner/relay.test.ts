import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { relay } from "./src/relay.ts";

// Owner: runner. A relay outage must not reject Terraform's pipe reader.
// The server can commit one write before losing its acknowledgement.
it("replays the same log sequence on a lost response and drains through an outage", async () => {
  const visible = new Map<string, string>();
  let loseAck = true;
  let expected = 0;
  const server = createServer(async (req, res) => {
    const sequence = String(req.headers["x-log-sequence"]);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = Buffer.concat(chunks).toString();
    if (sequence !== String(expected)) return res.writeHead(409).end();
    if (data === "outage") return res.writeHead(503).end();
    if (visible.has(sequence) && visible.get(sequence) !== data) return res.writeHead(409).end();
    visible.set(sequence, data);
    if (loseAck) {
      loseAck = false;
      return res.destroy();
    }
    expected++;
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const io = relay(
      {
        origin: "http://127.0.0.1:" + address.port,
        runId: "run-test",
        token: "test",
        relaySecret: "test",
      },
      new Set(),
      new AbortController().signal,
    );
    await io.log("first");
    await io.log("next");
    expect([...visible]).toEqual([
      ["0", "first"],
      ["1", "next"],
    ]);
    expect(io.logsIncomplete).toBe(false);
    await io.log("outage");
    await io.log("later");
    expect(io.logsIncomplete).toBe(true);
    expect([...visible.values()]).toEqual(["first", "next"]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

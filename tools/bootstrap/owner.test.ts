import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import { ownerConnection, runOrganization } from "./owner.ts";
import { digest } from "./upgrade-api.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// An agent may run against a changed checkout. The credential's independently
// supplied hostname must match before any call carries the secret.
test("a token injected by an agent is bound to its reviewed host", async () => {
  vi.stubEnv("TERROIR_OWNER_TOKEN", "tfc_u_example.testing");
  vi.stubEnv("TERROIR_OWNER_HOST", "tf.example.org");
  await expect(ownerConnection("https://different.example.org")).rejects.toThrow(
    "TERROIR_OWNER_HOST",
  );
  await expect(ownerConnection("https://tf.example.org")).resolves.toMatchObject({
    origin: "https://tf.example.org",
  });
});

// Exercise the real transfer boundary. Agents can lose the CLI after owner
// approval. On resumption, a verification diff must never be sent for approval.
test("a resumed installation checks its published head and refuses a nonempty second plan", async () => {
  const archive = Buffer.from("synthetic configuration");
  const configDigest = digest(archive);
  const installation = {
    installationId: "example",
    fingerprint: "1".repeat(64),
    workspaceId: "ws-example",
    configurationId: "cv-example",
    configDigest,
    runId: "run-first",
    verifyRunId: null as string | null,
    verified: false,
  };
  const ws = "/api/v2/workspaces/ws-example";
  const server = createServer(async (req, res) => {
    const respond = (value: unknown) => res.end(JSON.stringify(value));
    if (req.url === "/api/v1/admin/install") {
      if (req.method === "POST") {
        let input = "";
        for await (const chunk of req) input += chunk;
        const { action, configurationId } = JSON.parse(input);
        if (action === "verify") installation.verifyRunId = "run-second";
        else if (action !== "run" || configurationId) return res.writeHead(409).end();
      }
      return respond(installation);
    }
    if (req.url === ws)
      return respond({
        data: {
          id: "ws-example",
          attributes: { locked: false },
          relationships: { "current-state-version": { data: { id: "sv-1" } } },
        },
      });
    if (req.url === ws + "/current-state-version")
      return respond({
        data: {
          id: "sv-1",
          attributes: { status: "finalized", "marker-pending": false },
          relationships: { workspace: { data: { id: "ws-example" } } },
        },
      });
    if (req.url?.startsWith("/api/v2/runs/") && req.method === "GET") {
      const id = req.url.split("/").pop();
      return respond({
        data: {
          id,
          attributes: {
            status: id === "run-first" ? "applied" : "planned",
            "auto-apply": false,
            "is-destroy": false,
            "plan-only": false,
            "has-changes": true,
          },
          relationships: {
            workspace: { data: { id: "ws-example" } },
            "configuration-version": { data: { id: "cv-example" } },
          },
        },
      });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No local test address");
    const origin = "http://127.0.0.1:" + addr.port;
    const owner = {
      origin,
      request: (path: string, init?: RequestInit) => fetch(origin + path, init),
    };
    await expect(
      runOrganization(owner, "example", Buffer.from("changed"), "install"),
    ).rejects.toThrow("configuration changed");
    const result = await runOrganization(owner, "example", archive, "install");
    expect(result).toMatchObject({
      phase: "drift",
      runId: "run-second",
      message: origin + "/workspaces/ws-example/runs/run-second",
    });
    expect(result.blockers[0]).toMatch(/discard/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

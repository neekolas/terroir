import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { credentials } from "./src/credentials.ts";

// Owner: runner. Replacing the service account while a process is running
// must never change its identity through a subsequent metadata refresh.
it("keeps Google metadata refresh bound to the admitted service account", async () => {
  const serviceAccount = "plan@example.iam.gserviceaccount.com";
  let account = serviceAccount;
  const gateway = createServer((req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/internal/tf-credentials/v1/gcp" ||
      req.headers.authorization !== "Bearer test" ||
      req.headers["x-terroir-grant"] !== "1" ||
      req.headers["x-terroir-run"] !== "run-test"
    ) {
      res.writeHead(403).end();
      return;
    }
    res.end(
      JSON.stringify({
        serviceAccount: account,
        access_token: "test-credential",
        expires_in: 600,
        token_type: "Bearer",
        extra: "private",
      }),
    );
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  try {
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    const env: Record<string, string> = {};
    const close = await credentials(
      {
        origin: "http://127.0.0.1:" + address.port,
        token: "test",
        runId: "run-test",
        providers: { aws: false, epoch: "1", gcp: { serviceAccount } },
      },
      env,
      new Set(),
    );
    try {
      const url =
        "http://" +
        env.GCE_METADATA_HOST +
        "/computeMetadata/v1/instance/service-accounts/default/token";
      const refresh = () => fetch(url, { headers: { "Metadata-Flavor": "Google" } });
      const first = await refresh();
      expect(first.headers.get("Metadata-Flavor")).toBe("Google");
      expect(await first.json()).toEqual({
        access_token: "test-credential",
        expires_in: 600,
        token_type: "Bearer",
      });
      account = "apply@example.iam.gserviceaccount.com";
      expect((await refresh()).status).toBe(403);
    } finally {
      close();
    }
  } finally {
    gateway.close();
    gateway.closeAllConnections();
  }
});

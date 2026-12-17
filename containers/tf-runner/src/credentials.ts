import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { PhaseCommand } from "../../../packages/runner-port/src/index.ts";

export async function credentials(
  command: Pick<PhaseCommand, "providers" | "token" | "runId" | "origin">,
  env: Record<string, string>,
  secrets: Set<string>,
) {
  const { providers, token, runId, origin } = command;
  if (!providers.aws && !providers.gcp) return () => {};
  const phase = new AbortController();
  const auth = randomBytes(32).toString("hex");
  const base = "/computeMetadata/v1/";
  const account = "instance/service-accounts/default/";
  const email = providers.gcp?.serviceAccount;
  const project = email?.split("@")[1].split(".")[0];
  const server = createServer(async (req, res) => {
    const path = req.url?.split("?")[0];
    const aws = path === "/aws" && providers.aws && req.headers.authorization === auth;
    const gcp = email && path?.startsWith(base) && req.headers["metadata-flavor"] === "Google";
    if (req.method !== "GET" || (!aws && !gcp)) return res.writeHead(404).end();
    res.setHeader("Cache-Control", "no-store");
    if (gcp) {
      res.setHeader("Metadata-Flavor", "Google");
      switch (path?.slice(base.length)) {
        case "":
          return res.end("instance/\nproject/\n");
        case "project/project-id":
          return res.end(project);
        case "instance/service-accounts/":
          return res.end("default/\n" + email + "/\n");
        case account + "email":
          return res.end(email);
        case account + "scopes":
          return res.end("https://www.googleapis.com/auth/cloud-platform\n");
        case account + "token":
          break;
        default:
          return res.writeHead(404).end();
      }
    }
    try {
      const response = await fetch(
        origin + "/internal/tf-credentials/v1/" + (aws ? "aws" : "gcp"),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([phase.signal, AbortSignal.timeout(20_000)]),
          headers: {
            authorization: "Bearer " + token,
            "x-terroir-run": runId,
            "x-terroir-grant": providers.epoch,
          },
        },
      );
      if (!response.ok) {
        // A fresh SDK request can recheck the grant after a gateway outage.
        // Never forward a credential service error body to the provider.
        const { status } = response;
        const transient = status >= 500 || status === 408 || status === 429;
        await response.body?.cancel().catch(() => {});
        return res.writeHead(transient ? 502 : 403).end();
      }
      const data = (await response.json()) as Record<string, string | number>;
      phase.signal.throwIfAborted();
      if (!aws && data.serviceAccount !== email) return res.writeHead(403).end();
      const keys = aws
        ? ["AccessKeyId", "SecretAccessKey", "Token", "Expiration"]
        : ["access_token", "expires_in", "token_type"];
      const result = Object.fromEntries(keys.map((key) => [key, data[key]]));
      for (const key of ["SecretAccessKey", "Token", "access_token"]) {
        const secret = result[key];
        if (secret && typeof secret === "string") secrets.add(secret);
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
      res.writeHead(502).end();
    }
  });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", accept);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Credential service failed");
  const host = "127.0.0.1:" + address.port;
  if (providers.aws) {
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI = "http://" + host + "/aws";
    env.AWS_CONTAINER_AUTHORIZATION_TOKEN = auth;
    secrets.add(auth);
  }
  if (email) env.GCE_METADATA_HOST = host;
  return () => {
    // Closing the listener alone leaves in-flight gateway requests alive.
    phase.abort();
    server.close();
    server.closeAllConnections();
  };
}

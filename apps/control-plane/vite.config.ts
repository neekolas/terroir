import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A local stack sends webhooks to the receiver of a test and never to a real
// host. Vite leaves this plugin out of every build.
const sender = fileURLToPath(new URL("src/webhooks/fetch.ts", import.meta.url));
if (!existsSync(sender)) throw Error("Local webhooks would go to real hosts without " + sender);
const receiver = {
  name: "webhook-receiver",
  apply: "serve" as const,
  transform(_: string, id: string) {
    if (id !== sender) return;
    const origin = JSON.stringify("http://127.0.0.1:" + process.env.TERROIR_MOCK_PORT);
    return `export const send = (url, init) => {
      const { host, pathname, search } = new URL(url);
      const headers = { ...init.headers, "X-Webhook-Host": host };
      return fetch(${origin} + pathname + search, { ...init, headers });
    };`;
  },
};

export default defineConfig(({ mode }) => {
  const publicDir = "../web/dist/client";
  if (mode === "production" && !existsSync(publicDir + "/index.html"))
    throw Error("Build @terroir-infra/web first");
  return {
    publicDir,
    plugins: [
      receiver,
      cloudflare({
        inspectorPort: Number(process.env.TERROIR_INSPECTOR_PORT) || false,
        persistState: process.env.TERROIR_TMP ? { path: process.env.TERROIR_TMP + "/state" } : true,
      }),
    ],
  };
});

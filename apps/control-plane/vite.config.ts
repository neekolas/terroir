import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { existsSync } from "node:fs";
export default defineConfig(({ mode }) => {
  const publicDir = "../web/dist/client";
  if (mode === "production" && !existsSync(publicDir + "/index.html"))
    throw Error("Build @terroir-infra/web first");
  return {
    publicDir,
    plugins: [
      cloudflare({
        inspectorPort: Number(process.env.TERROIR_INSPECTOR_PORT) || false,
        persistState: process.env.TERROIR_TMP ? { path: process.env.TERROIR_TMP + "/state" } : true,
      }),
    ],
  };
});

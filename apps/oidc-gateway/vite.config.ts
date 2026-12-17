import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { deployment } from "./build.ts";

// Bundle the full allowlist, even when it exceeds one Worker variable.
// Compare its digest with the config digest before every RPC.
export default defineConfig({
  plugins: [cloudflare({ inspectorPort: false })],
  define: { __GATEWAY__: JSON.stringify(deployment(process.env.TERROIR_GATEWAY_MANIFEST)) },
});

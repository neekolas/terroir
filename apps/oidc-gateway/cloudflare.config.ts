import { version } from "../../tools/release/runtime-version.ts";
import { gatewayConfig } from "../../tools/bootstrap/deploy-gateway-config.ts";
import { defineConfig } from "cf/config";
import { deployment } from "./build.ts";

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw new Error("Gateway previews are disabled");
  const local = mode === "development" || mode === "test";
  const { accountId, worker } = gatewayConfig(
    process.env,
    version,
    local,
    deployment(process.env.TERROIR_GATEWAY_MANIFEST),
  );
  return { accountId, worker: { ...worker, entrypoint: "./src/index.ts" } };
});

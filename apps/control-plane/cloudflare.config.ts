import { version } from "../../tools/release/runtime-version.ts";
import { controlConfig } from "../../tools/bootstrap/deploy-config.ts";
import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw Error("Deployments must use an Access-protected custom domain");
  const local = mode === "development" || mode === "test";
  const { worker, containers } = controlConfig(process.env, version, local);
  return {
    containers: [...containers],
    worker: {
      ...worker,
      compatibilityFlags: [...worker.compatibilityFlags],
      triggers: [...worker.triggers],
      entrypoint,
    },
  };
});

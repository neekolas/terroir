// Publish the compiled Worker entry separately from installation-specific
// bindings. The CLI fills in the approved gateway manifest on deployment.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { relative, resolve } from "node:path";

const app = relative(resolve(import.meta.dirname, "../.."), process.cwd());
if (!["apps/control-plane", "apps/oidc-gateway"].includes(app))
  throw new Error("Expected Worker directory");
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  ...(app === "apps/oidc-gateway" ? { TERROIR_GATEWAY_TEMPLATE: "1" } : {}),
};
execFileSync("cf", ["build", "--mode", "test"], { env, stdio: "inherit" });
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
copyFileSync(".cloudflare/output/v1/workers/default/bundle/index.js", "dist/index.js");

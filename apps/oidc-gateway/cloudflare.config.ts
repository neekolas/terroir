import { version } from "../../tools/release/runtime-version.ts";
import { bindings, defineConfig } from "cf/config";
import { deployment } from "./build.ts";
import { audiences } from "./src/manifest.ts";

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw new Error("Gateway previews are disabled");
  const { manifest, digest } = deployment(process.env.TERROIR_GATEWAY_MANIFEST);
  const name = process.env.GATEWAY_NAME;
  const worker = process.env.WORKER_NAME;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!name && mode !== "development" && mode !== "test")
    throw new Error("Set GATEWAY_NAME explicitly");
  if (manifest.grants.length && (!worker || !account || !/^[a-f0-9]{32}$/.test(account))) {
    throw new Error("A configured gateway requires WORKER_NAME and CLOUDFLARE_ACCOUNT_ID");
  }
  const tokens = Object.fromEntries(
    audiences(manifest).map((audience, i) => [
      "TOKEN_" + i,
      bindings.oidcToken({ audience, alg: "RS256" }),
    ]),
  );
  return {
    accountId: account,
    worker: {
      name: name || "terroir-local-gateway",
      entrypoint: "./src/index.ts",
      compatibilityDate: "2026-12-16",
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true, traces: { enabled: true }, redactQueryString: true },
      env: {
        ...tokens,
        ...(worker && manifest.grants.length
          ? { AUTHORITY: bindings.worker({ worker, exportName: "GatewayAuthority" }) }
          : {}),
        ISSUER: bindings.text(account ? "https://oidc.cloudflare.com/accounts/" + account : ""),
        TERROIR_VERSION: bindings.text(version),
        DIGEST: bindings.text(digest),
      },
    },
  };
});

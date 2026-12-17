import { bindings } from "cf/config";
import { audiences, type Manifest } from "../../apps/oidc-gateway/src/manifest.ts";
type Settings = Record<string, string | undefined>;

export function gatewayConfig(
  env: Settings,
  version: string,
  local: boolean,
  { manifest, digest }: { manifest: Manifest; digest: string },
) {
  const name = env.GATEWAY_NAME;
  const worker = env.WORKER_NAME;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!name && !local) throw new Error("Set GATEWAY_NAME explicitly");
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
      compatibilityDate: "2026-12-16",
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true, traces: { enabled: true }, redactQueryString: true },
      env: {
        ...tokens,
        ...(env.TERROIR_INSTALL_ID
          ? { TERROIR_INSTALL_ID: bindings.text(env.TERROIR_INSTALL_ID) }
          : {}),
        ...(worker && manifest.grants.length
          ? { AUTHORITY: bindings.worker({ worker, exportName: "GatewayAuthority" }) }
          : {}),
        ISSUER: bindings.text(account ? "https://oidc.cloudflare.com/accounts/" + account : ""),
        TERROIR_VERSION: bindings.text(version),
        DIGEST: bindings.text(digest),
      },
    },
  } as const;
}

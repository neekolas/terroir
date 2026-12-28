import { Halt } from "./errors.ts";
import { cloudflare } from "./provision-api.ts";
import { accountSubdomain, isWorkersDev, workersHostname } from "./hostname.ts";

export type Bindings = Record<string, string>;
export { Halt };
// A new hostname can briefly return server errors or a workers.dev discovery
// 404 until Cloudflare has distributed the Worker. Only initial exposure retries.
export class Unready extends Halt {}

// Only curated messages cross the CLI boundary. A failed response can contain
// bearer credentials or state, even when the request itself was anonymous.
export async function request(url: string, token?: string, body?: unknown) {
  return fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
    method: body === undefined ? "GET" : "POST",
    // Interactive Terraform and cf calls can block Node past the peer's
    // idle timeout. Avoid reusing such a socket for a subsequent write.
    headers: {
      Connection: "close",
      ...(token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function reach(url: string, token?: string) {
  const response = await request(url, token);
  if (response.status >= 500)
    throw new Unready("The service is unavailable. Check the Worker. HTTP " + response.status);
  return response;
}

async function get<T>(url: string, token?: string) {
  const response = await reach(url, token);
  if (response.status !== 200)
    throw new Halt(
      "Service check failed. Check the route and operator login. HTTP " + response.status,
    );
  return response.json<T>();
}

export async function workers(
  env: Bindings,
  token: string,
  expected: "absent" | "unrouted" | "attached",
) {
  const workersDev = expected === "attached" && isWorkersDev(env.APP_ORIGIN);
  if (workersDev) {
    const subdomain = await accountSubdomain(cloudflare(token), env.CLOUDFLARE_ACCOUNT_ID);
    if (env.APP_ORIGIN !== "https://" + workersHostname(env.WORKER_NAME, subdomain))
      throw new Halt("The account's workers.dev hostname differs from this installation.");
  }
  for (const name of [env.WORKER_NAME, env.GATEWAY_NAME]) {
    const result = await request(
      "https://api.cloudflare.com/client/v4/accounts/" +
        encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID) +
        "/workers/workers/" +
        encodeURIComponent(name),
      token,
    );
    const info = await result.json<{
      success: boolean;
      errors?: unknown[];
      result?: {
        name: string;
        deployed_on: string | null;
        subdomain?: { enabled: boolean; previews_enabled: boolean; url?: string };
        references?: { domains: { hostname: string }[] };
      };
    }>();
    if (expected === "absent") {
      if (result.status === 404 && info.success === false && info.errors?.length) continue;
      throw new Halt(
        "Could not confirm both Worker names are unused. Inspect the initial deployment.",
      );
    }
    const worker = info.result;
    const domains = worker?.references?.domains;
    const attached = expected === "attached" && name === env.WORKER_NAME;
    const custom = attached && !workersDev;
    const subdomain = attached && workersDev;
    if (
      result.status !== 200 ||
      info.success !== true ||
      worker?.name !== name ||
      !worker.deployed_on ||
      !Array.isArray(domains) ||
      domains.length !== (custom ? 1 : 0) ||
      (custom && "https://" + domains[0].hostname !== env.APP_ORIGIN) ||
      worker.subdomain?.enabled !== subdomain ||
      (subdomain &&
        worker.subdomain?.url !== undefined &&
        worker.subdomain.url !== env.APP_ORIGIN &&
        worker.subdomain.url !== env.APP_ORIGIN + "/") ||
      worker.subdomain?.previews_enabled !== false
    )
      throw new Halt(
        "Check both Worker deployments. Only the control plane may serve the chosen hostname. Disable previews.",
      );
  }
}

export async function probe(env: Bindings, report: (message: string) => void = console.error) {
  const origin = env.APP_ORIGIN;
  const response = await reach(origin + "/.well-known/terraform.json");
  if (response.status === 404 && isWorkersDev(origin))
    throw new Unready("The workers.dev hostname is not serving Terraform discovery yet.");
  if (response.status !== 200)
    throw new Halt("Check the Terraform discovery route. HTTP " + response.status);
  const discovery = await response.json<{
    "tfe.v2": string;
    "login.v1": { authz: string; token: string };
  }>();
  const ping = await reach(origin + "/api/v2/ping");
  const denied = await reach(origin + "/api/v2/account/details", "invalid");
  if (
    discovery["tfe.v2"] !== "/api/v2/" ||
    discovery["login.v1"]?.authz !== "/oauth/authorize" ||
    discovery["login.v1"]?.token !== "/oauth/token" ||
    ping.status !== 204 ||
    ping.headers.get("TFP-API-Version") !== "2.7" ||
    denied.status !== 401 ||
    (await denied.json<{ errors: { status: string }[] }>()).errors?.[0]?.status !== "401"
  )
    throw new Halt("Check Terraform discovery, ping and application bearer authentication.");
  for (const path of ["/", "/oauth/authorize", "/api/internal/session", "/ws/"]) {
    const result = await reach(origin + path);
    const location = result.headers.get("location");
    if (
      result.status !== 302 ||
      !location ||
      new URL(location, origin).origin !== "https://" + env.ACCESS_TEAM_DOMAIN
    )
      throw new Halt(
        "Expected a Cloudflare Access redirect on " + path + ". Review Access policies.",
      );
  }
  if (env.MCP_ACCESS_AUD) {
    // Access answers programs with its own 401. Only Terroir sends "errors".
    const result = await reach(origin + "/mcp");
    const body = await result.json<{ errors?: unknown } | null>().catch(() => null);
    if (result.status < 300 || body?.errors)
      throw new Halt(
        "Expected a Cloudflare Access sign-in on /mcp. Review the Access application for agents.",
      );
    if (result.status !== 401 || !result.headers.has("www-authenticate"))
      report(
        "Agents may be unable to sign in. Check that Managed OAuth is on for the Access application of /mcp.",
      );
  }
}

export async function emptyWorkspace(env: Bindings, token: string, expected?: string) {
  const base = env.APP_ORIGIN + "/api/v2";
  const org = base + "/organizations/" + env.ORG_NAME;
  const account = await request(base + "/account/details", token);
  if (account.status !== 200)
    throw new Halt(
      "Credential was rejected. Check the owner login or use org-owner for setup recovery.",
    );
  const identity = (await account.json<{ data: { id: string; attributes: { owner: boolean } } }>())
    .data;
  if (
    token.startsWith("tfc_boot_")
      ? identity?.id !== "bootstrap"
      : identity?.attributes?.owner !== true
  )
    throw new Halt("Expected the bootstrap credential or a human owner.");
  if ((await get<{ data: { id: string } }>(org, token)).data?.id !== env.ORG_NAME)
    throw new Halt("Unexpected organization.");
  const workspace = await request(org + "/workspaces/platform-bootstrap", token);
  if (
    !expected &&
    workspace.status === 404 &&
    (await workspace.json<{ errors: { detail: string }[] }>()).errors?.[0]?.detail ===
      "Workspace not found."
  )
    return;
  const data =
    workspace.status === 200
      ? (
          await workspace.json<{
            data: {
              id: string;
              attributes: { name: string; locked: boolean };
              relationships: { "current-state-version": { data: unknown } };
            };
          }>()
        ).data
      : undefined;
  if (
    !expected ||
    !/^ws-[\w-]+$/.test(expected) ||
    data?.id !== expected ||
    data.attributes?.name !== "platform-bootstrap" ||
    data.attributes.locked !== false ||
    data.relationships?.["current-state-version"]?.data !== null ||
    (await request(base + "/workspaces/" + expected + "/current-state-version", token)).status !==
      404
  )
    throw new Halt(
      "Expected the original, empty platform-bootstrap workspace. Inspect both heads.",
    );
}

export async function drained(env: Bindings, token: string, revision?: number) {
  const info = await get<{
    enabled: boolean;
    ready: boolean;
    partial: boolean;
    revision: number;
    blockers: unknown[];
  }>(env.APP_ORIGIN + "/api/v1/admin/maintenance", token);
  if (
    info.enabled !== true ||
    info.ready !== true ||
    info.partial !== false ||
    !Number.isSafeInteger(info.revision) ||
    (revision !== undefined && info.revision !== revision) ||
    !Array.isArray(info.blockers) ||
    info.blockers.length !== 0
  )
    throw new Halt(
      "Drain required. Confirm maintenance is enabled, ready and unchanged before deploying.",
    );
  return info.revision;
}

export async function gateway(env: Bindings, token: string, expected?: string) {
  const { data } = await get<{
    data: {
      issuer: string;
      digest: string;
      grants: { enabled: boolean; needsRevocation: boolean }[];
    };
  }>(env.APP_ORIGIN + "/api/v1/admin/gateway", token);
  if (
    data?.issuer !== "https://oidc.cloudflare.com/accounts/" + env.CLOUDFLARE_ACCOUNT_ID ||
    !/^[0-9a-f]{64}$/.test(data.digest) ||
    (expected && data.digest !== expected) ||
    !Array.isArray(data.grants)
  )
    throw new Halt(
      "Unexpected gateway issuer or digest. Inspect the deployment before continuing.",
    );
  if (data.grants.some((g) => g.enabled !== false || g.needsRevocation !== false))
    throw new Halt("Revoke existing gateway grants before deploying.");
}

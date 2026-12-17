import { Diagnostic, env, event, input, integer, mask, requireThat } from "./github.ts";

export type Permission = "read" | "plan" | "queue" | "apply";
interface Grant {
  token: string;
  token_id: string;
  ttl_seconds: number;
  expires_at: string;
  granted_permission: Permission;
  scope: { organization: string; workspace_id: string };
}

export function settings(permission: Permission, cleanup = false) {
  const context = event(permission);
  const get = (name: string) => (cleanup ? env("STATE_" + name) : input(name));
  const hostname = get("hostname").toLowerCase();
  const organization = get("organization");
  const workspace = get("workspace");
  requireThat(
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(hostname) &&
      new URL("https://" + hostname).host === hostname,
    "Use a DNS hostname without scheme or path",
  );
  for (const name of [organization, workspace]) {
    requireThat(
      /^[\w-][\w.-]{0,127}$/.test(name) && !name.includes("-->"),
      "Invalid organization or workspace name",
    );
  }
  const edge: Record<string, string> = {};
  const id = input("cf-access-client-id", "");
  const secret = input("cf-access-client-secret", "");
  if (id || secret) {
    requireThat(id && secret, "Supply both Cloudflare Access inputs");
    mask(secret);
    edge["CF-Access-Client-Id"] = id;
    edge["CF-Access-Client-Secret"] = secret;
  }
  return {
    context,
    hostname,
    organization,
    workspace,
    permission,
    edge,
    origin: "https://" + hostname,
    ttl: cleanup ? 60 : integer("token-ttl", 60, 900, 900),
  };
}
export type Settings = ReturnType<typeof settings>;

export async function request(
  label: string,
  url: URL | string,
  options: RequestInit,
  timeout = 30_000,
) {
  try {
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout),
    });
    requireThat(response.ok, `${label} failed with HTTP ${response.status}`);
    return response;
  } catch (error) {
    if (error instanceof Diagnostic) throw error;
    throw new Diagnostic(label + " failed. Check connectivity, TLS and the configured origin.");
  }
}

export async function exchange(config: Settings, signal?: AbortSignal) {
  const { origin, workspace, organization, permission, ttl, edge } = config;
  const url = new URL(env("ACTIONS_ID_TOKEN_REQUEST_URL"));
  requireThat(url.protocol === "https:", "GitHub OIDC requires HTTPS");
  url.searchParams.set("audience", origin);
  const proof = await request("GitHub OIDC", url, {
    signal,
    headers: { authorization: "Bearer " + env("ACTIONS_ID_TOKEN_REQUEST_TOKEN") },
  });
  const { value: jwt } = (await proof.json()) as { value: string };
  mask(jwt);
  const response = await request("Terroir token exchange", origin + "/api/v1/ci/token-exchange", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", ...edge },
    body: JSON.stringify({ jwt, organization, workspace, permission, ttl_seconds: ttl }),
  });
  const grant = (await response.json()) as Grant;
  mask(grant.token);
  const expires = Date.parse(grant.expires_at);
  requireThat(
    /^tfc_ci_[\w.-]+$/.test(grant.token) &&
      grant.granted_permission === permission &&
      grant.scope.organization === organization &&
      /^ws-[\w-]+$/.test(grant.scope.workspace_id) &&
      Number.isInteger(grant.ttl_seconds) &&
      grant.ttl_seconds >= 60 &&
      grant.ttl_seconds <= ttl &&
      expires > Date.now(),
    "Invalid or mismatched CI grant",
  );
  return { ...grant, expires, bookmark: response.headers.get("x-terroir-d1-bookmark") ?? "" };
}

export type Resource = {
  id: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data: { id: string } | null }>;
};

export async function connect(config: Settings, signal?: AbortSignal) {
  let grant = await exchange(config, signal);
  const workspaceId = grant.scope.workspace_id;
  const { origin, edge } = config;
  async function api(path: string, body?: unknown) {
    if (Date.now() >= grant.expires - 30_000) {
      grant = await exchange(config, signal);
      requireThat(grant.scope.workspace_id === workspaceId, "Workspace changed during the run");
    }
    const headers: Record<string, string> = {
      ...edge,
      authorization: "Bearer " + grant.token,
      "content-type": "application/vnd.api+json",
    };
    if (path === "runs" && body) headers["idempotency-key"] = crypto.randomUUID();
    if (grant.bookmark) headers["x-terroir-d1-bookmark"] = grant.bookmark;
    const response = await request(
      body ? "Terroir write" : "Terroir read",
      origin + "/api/v2/" + path,
      {
        method: body ? "POST" : "GET",
        signal,
        headers,
        body: JSON.stringify(body),
      },
    );
    grant.bookmark = response.headers.get("x-terroir-d1-bookmark") ?? grant.bookmark;
    return response;
  }
  async function resource(path: string, body?: unknown) {
    const response = await api(path, body);
    const { data } = (await response.json()) as { data: Resource };
    requireThat(typeof data.id === "string" && /^[\w-]+$/.test(data.id), "Invalid resource ID");
    return data;
  }
  return { api, resource, workspaceId };
}
export type Client = Awaited<ReturnType<typeof connect>>;

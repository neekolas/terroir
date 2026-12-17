import { setTimeout as sleep } from "node:timers/promises";
import { Diagnostic, env, event, input, integer, mask, requireThat } from "./github.ts";

export type Permission = "read" | "plan" | "queue" | "apply";
interface Grant {
  token: string;
  token_id: string;
  subject_id: string;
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
  return {
    context,
    hostname,
    organization,
    workspace,
    permission,
    origin: "https://" + hostname,
    ttl: cleanup ? 60 : integer("token-ttl", 60, 900, 900),
  };
}
export type Settings = ReturnType<typeof settings>;

class Transient extends Diagnostic {
  constructor(
    message: string,
    readonly response?: Response,
  ) {
    super(message);
  }
}

function retryAfter(response?: Response) {
  const value = response?.headers.get("retry-after")?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, (Date.parse(value) || 0) - Date.now());
}

async function json(response: Response) {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Diagnostic("Invalid JSON response");
    throw new Transient("Could not finish reading the response");
  }
}

export async function request(
  label: string,
  url: URL | string,
  options: RequestInit,
  timeout = 30_000,
) {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
    : AbortSignal.timeout(timeout);
  try {
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      const { status } = response;
      void response.body?.cancel().catch(() => {});
      const message = `${label} failed with HTTP ${status}`;
      if (status === 408 || status === 429 || status >= 500) throw new Transient(message, response);
      throw new Diagnostic(message);
    }
    return response;
  } catch (error) {
    if (error instanceof Diagnostic) throw error;
    if (signal.aborted) throw new Transient(label + " timed out");
    throw new Transient(label + " failed. Check connectivity, TLS and the configured origin.");
  }
}

export async function exchange(config: Settings, signal?: AbortSignal) {
  const { origin, workspace, organization, permission, ttl } = config;
  const url = new URL(env("ACTIONS_ID_TOKEN_REQUEST_URL"));
  requireThat(url.protocol === "https:", "GitHub OIDC requires HTTPS");
  url.searchParams.set("audience", origin);
  const proof = await request("GitHub OIDC", url, {
    signal,
    headers: { authorization: "Bearer " + env("ACTIONS_ID_TOKEN_REQUEST_TOKEN") },
  });
  const { value: jwt } = (await json(proof)) as { value: string };
  mask(jwt);
  const response = await request("Terroir token exchange", origin + "/api/v1/ci/token-exchange", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jwt, organization, workspace, permission, ttl_seconds: ttl }),
  });
  const grant = (await json(response)) as Grant;
  mask(grant.token);
  const expires = Date.parse(grant.expires_at);
  requireThat(
    /^tfc_ci_[\w.-]+$/.test(grant.token) &&
      /^ci-[a-f0-9]{64}$/.test(grant.subject_id) &&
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
  attributes: Record<string, unknown> & { actions?: Record<string, unknown> };
  relationships?: Record<string, { data: { id: string } | null }>;
};

export async function connect(
  config: Settings,
  budget?: { deadline: number; signal: AbortSignal },
) {
  const signal = budget?.signal;
  function checkDeadline() {
    requireThat(
      !budget || (!budget.signal.aborted && Date.now() < budget.deadline),
      "Job deadline expired",
    );
  }
  // Only a complete GET or a new exchange with a fresh proof is repeatable.
  // Never retry a mutation or reuse the JWT from an interrupted exchange.
  async function recover<T>(operation: () => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      checkDeadline();
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof Transient)) throw error;
        const delay = Math.max(500 * 2 ** attempt, retryAfter(error.response));
        if (!budget || attempt >= 3 || delay >= budget.deadline - Date.now())
          throw new Diagnostic(error.message);
        await sleep(delay, undefined, { signal });
      }
    }
  }
  const issue = () => recover(() => exchange(config, signal));
  let grant = await issue();
  const workspaceId = grant.scope.workspace_id;
  const subjectId = grant.subject_id;
  const { origin } = config;
  async function api(path: string, body?: unknown) {
    if (Date.now() >= grant.expires - 30_000) {
      const fresh = await issue();
      requireThat(
        fresh.scope.workspace_id === workspaceId && fresh.subject_id === subjectId,
        "The workspace, GitHub identity or trust rule changed during the run",
      );
      grant = fresh;
    }
    checkDeadline();
    const headers: Record<string, string> = {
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
  function read(path: string) {
    return recover(async () => {
      const response = await api(path);
      return { payload: await json(response), retryAfter: retryAfter(response) };
    });
  }
  async function resource(path: string, body?: unknown) {
    const payload = body ? await json(await api(path, body)) : (await read(path)).payload;
    const { data } = payload as { data: Resource };
    requireThat(typeof data.id === "string" && /^[\w-]+$/.test(data.id), "Invalid resource ID");
    return data;
  }
  async function approve(id: string) {
    const path = "runs/" + id + "/actions/apply";
    try {
      await api(path, { comment: "Explicitly approved by the protected GitHub Actions job" });
      return { kind: "accepted" } as const;
    } catch (error) {
      // Only this gate proves the request never reached the run handler.
      const response = error instanceof Transient ? error.response : undefined;
      if (
        response?.status === 503 &&
        response.url === origin + "/api/v2/" + path &&
        response.headers.get("x-terroir-admission") === "paused"
      )
        return { kind: "paused", retryAfter: retryAfter(response) } as const;
      throw error;
    }
  }
  return { api, read, resource, approve, workspaceId, subjectId };
}
export type Client = Awaited<ReturnType<typeof connect>>;

import { createHash } from "node:crypto";
import { isRelease } from "../../packages/domain/src/release.ts";
import { Halt } from "./probes.ts";

export type Operation = {
  id: string;
  revision: number;
  phase: "draining" | "core" | "configuring" | "verifying" | "complete";
  workspaceId: string;
  release: string;
  releaseDigest: string;
  configDigest: string | null;
  configurationId: string | null;
  runId: string | null;
  gatewayDigest?: string;
};
export type Status = { running: string; upgrade: Operation | null; completed: Operation | null };
export interface Connection {
  origin: string;
  workspaceId: string;
  request(path: string, init?: RequestInit): Promise<Response>;
}

export class Unavailable extends Halt {}
export const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Halt(message);
}

type Resource = {
  id: string;
  attributes: Record<string, unknown> & { status: string; actions?: Record<string, boolean> };
  relationships?: Record<string, { data: { id: string } | null }>;
};

async function read<T>(response: Response) {
  try {
    return (await response.json()) as T;
  } catch {
    throw new Halt("Invalid response from the upgrade API. Check the deployment before resuming.");
  }
}

// Signed paths are capabilities. Never send the owner's bearer token with them
// or allow a redirect to forward a configuration archive.
export async function signed(origin: string, address: unknown, path: string, body?: Uint8Array) {
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : null;
  ensure(
    url?.origin === origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/signed\/[\w-]+\.\d+$/.test(url.pathname.slice(0, -path.length)) &&
      url.pathname.endsWith(path),
    "Unexpected signed transfer address. Check the installation hostname.",
  );
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(90_000),
    ...(body
      ? {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: new Uint8Array(body),
        }
      : {}),
  }).catch(() => {
    throw new Halt("Transfer interrupted. Check network connectivity and resume.");
  });
  ensure(
    response.status === 200,
    "Transfer failed. Check the owner login and resume. HTTP " + response.status,
  );
  return response;
}

const endpoint = "/api/v1/admin/upgrade";

export function client(options: Connection) {
  const workspace = "/api/v2/workspaces/" + options.workspaceId;
  async function call(
    path: string,
    body?: unknown,
    upgradeId?: string,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await options
      .request(path, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "Content-Type": path.startsWith("/api/v2/")
            ? "application/vnd.api+json"
            : "application/json",
          ...(upgradeId ? { "X-Terroir-Upgrade": upgradeId } : {}),
        },
        body: JSON.stringify(body),
      })
      .catch((error: unknown) => {
        if (error instanceof Halt) throw error;
        throw new Unavailable("Unable to reach Terroir. Check connectivity and resume.");
      });
    if (response.status >= 500)
      throw new Unavailable(
        "Upgrade API unavailable. Inspect service health and resume. HTTP " + response.status,
      );
    ensure(
      response.ok,
      method +
        " " +
        path +
        " failed. Check the owner login and upgrade status before resuming. HTTP " +
        response.status,
    );
    return response;
  }
  async function api<T>(path: string, body?: unknown, upgradeId?: string) {
    return read<T>(await call(path, body, upgradeId));
  }
  async function resource(path: string, body?: unknown, upgradeId?: string) {
    const { data } = await api<{ data: Resource }>(path, body, upgradeId);
    ensure(data?.attributes && typeof data.id === "string", "Unexpected Terraform API response.");
    return data;
  }
  async function upload(op: Operation, archive: Uint8Array) {
    const cvPath = workspace + "/configuration-versions";
    const original =
      op.configurationId &&
      (await resource("/api/v2/configuration-versions/" + op.configurationId));
    if (original) {
      ensure(original.id === op.configurationId, "Configuration changed during the upgrade.");
      if (original.attributes.status === "uploaded") return original.id;
      ensure(
        original.attributes.status === "pending",
        "Configuration expired. Request a fresh plan with --resume --retry " + op.id,
      );
    }
    const cv = await resource(
      cvPath,
      {
        data: {
          type: "configuration-versions",
          attributes: { "auto-queue-runs": false, speculative: false, provisional: true },
        },
      },
      op.id,
    );
    ensure(
      /^cv-[\w-]+$/.test(cv.id) && (!original || original.id === cv.id),
      "Unexpected bootstrap configuration ID.",
    );
    if (cv.attributes.status === "pending") {
      await signed(
        options.origin,
        cv.attributes["upload-url"],
        "/configuration-versions/" + cv.id + "/upload",
        archive,
      );
    } else ensure(cv.attributes.status === "uploaded", "Configuration upload unavailable.");
    return cv.id;
  }
  async function status(body?: unknown) {
    const result = await api<Status>(endpoint, body);
    ensure(isRelease(result.running), "Check the running Terroir version before continuing.");
    for (const op of [result.upgrade, result.completed]) {
      ensure(
        op === null ||
          (op &&
            /^upgrade-[a-zA-Z0-9]+$/.test(op.id) &&
            isRelease(op.release) &&
            ["draining", "core", "configuring", "verifying", "complete"].includes(op.phase) &&
            (op.runId === null || /^run-[a-zA-Z0-9]+$/.test(op.runId)) &&
            (op.configurationId === null || /^cv-[\w-]+$/.test(op.configurationId)) &&
            Number.isSafeInteger(op.revision)),
        "Unexpected upgrade metadata. Check the owner login and release.",
      );
    }
    return result;
  }
  return {
    status: () => status(),
    transition: (action: string, op: Operation | null, extra: Record<string, string> = {}) =>
      status({
        action,
        ...(op ? { id: op.id, revision: op.revision } : {}),
        ...extra,
      }),
    maintenance: () =>
      api<{
        revision: number;
        enabled: boolean;
        ready: boolean;
        partial: boolean;
        blockers: unknown[];
      }>("/api/v1/admin/maintenance"),
    // A controller crash may leave a pinned ID before the run object exists.
    // Only a confirmed absence allows us to replay that idempotent create.
    async missing(op: Operation) {
      if (!op.runId) return true;
      const r = await options.request("/api/v2/runs/" + op.runId, {
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      await r.body?.cancel();
      ensure(
        r.status === 200 || r.status === 404,
        "Check the pinned bootstrap run before resuming.",
      );
      return r.status === 404;
    },
    async queue(op: Operation, archive: Uint8Array) {
      const id = await upload(op, archive);
      const run = await resource(
        "/api/v2/runs",
        {
          data: {
            type: "runs",
            attributes: {
              "auto-apply": false,
              "allow-empty-apply": true,
              message: "Upgrade Terroir to " + op.release,
            },
            relationships: {
              workspace: { data: { type: "workspaces", id: op.workspaceId } },
              "configuration-version": { data: { type: "configuration-versions", id } },
            },
          },
        },
        op.id,
      );
      ensure(/^run-[a-zA-Z0-9]+$/.test(run.id), "Unexpected bootstrap run ID.");
      return { runId: run.id, configurationId: id };
    },
    async run(op: Operation) {
      ensure(op.runId && op.configurationId, "No bootstrap run has been admitted.");
      const run = await resource("/api/v2/runs/" + op.runId);
      ensure(
        run.id === op.runId &&
          run.relationships?.workspace?.data?.id === op.workspaceId &&
          run.relationships["configuration-version"]?.data?.id === op.configurationId &&
          run.attributes["auto-apply"] === false &&
          run.attributes["is-destroy"] === false,
        "Bootstrap run does not match the pinned configuration.",
      );
      return run;
    },
    async review(run: Resource) {
      const planId = run.relationships?.plan?.data?.id;
      ensure(planId && planId === "plan-" + run.id.slice(4), "Unexpected saved plan ID.");
      const path = "/api/v2/plans/" + planId;
      const plan = await resource(path);
      const hash = plan.attributes["plan-sha256"];
      ensure(
        plan.id === planId &&
          plan.attributes.status === "finished" &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/.test(hash),
        "No verified saved plan is available for approval.",
      );
      const display = path + "/json-output-redacted";
      const response = await options.request(display, {
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      ensure(
        response.status === 307,
        "Could not open the redacted plan. Inspect the run before resuming.",
      );
      const result = await signed(
        options.origin,
        response.headers.get("Location"),
        display.slice("/api/v2".length),
      );
      return { sha256: hash, operations: await describeChanges(result) };
    },
    async approve(op: Operation, plan: string) {
      const response = await call(
        "/api/v2/runs/" + op.runId + "/actions/apply",
        {
          "plan-sha256": plan,
          comment: "Owner approved Terroir " + op.release + " upgrade " + op.id,
        },
        op.id,
      );
      ensure(
        response.status === 202,
        "Unexpected approval response. Inspect the run before resuming.",
      );
    },
    async published() {
      const ws = await resource(workspace);
      const head = await resource(workspace + "/current-state-version");
      return (
        ws.id === options.workspaceId &&
        ws.attributes.locked === false &&
        head.relationships?.workspace?.data?.id === ws.id &&
        head.id === ws.relationships?.["current-state-version"]?.data?.id &&
        head.attributes.status === "finalized" &&
        head.attributes["marker-pending"] === false
      );
    },
    async gateway() {
      const { data } = await api<{
        data: { digest: string; version: string; grants: GatewayGrant[] };
      }>("/api/v1/admin/gateway");
      ensure(
        /^[a-f0-9]{64}$/.test(data?.digest) && Array.isArray(data.grants),
        "Invalid gateway status.",
      );
      for (const g of data.grants)
        ensure(
          /^ws-[\w-]+$/.test(g.workspaceId) && ["plan", "apply"].includes(g.phase),
          "Invalid gateway target.",
        );
      return data;
    },
    async changeGrant(grant: GatewayGrant, enableDigest?: string) {
      const path = "/api/v1/admin/gateway/" + grant.workspaceId + "/" + grant.phase;
      const response = enableDigest
        ? await call(path + "/" + enableDigest, {})
        : await call(path, undefined, undefined, "DELETE");
      const { data } = await read<{ data: { enabled: boolean } }>(response);
      ensure(data?.enabled === Boolean(enableDigest), "Could not verify a grant transition.");
    },
  };
}
export type Client = ReturnType<typeof client>;
export interface GatewayGrant {
  workspaceId: string;
  projectId: string;
  audience: string;
  phase: string;
  aws: unknown;
  gcp: unknown;
  enabled: boolean;
  needsRevocation: boolean;
  state: string;
}

type Change = { actions: string[]; importing?: unknown };
type Item = { address: string; previous_address?: string; change: Change };
async function describeChanges(response: Response) {
  const plan = await read<{
    resource_changes: Item[];
    resource_drift: Item[];
    output_changes: Record<string, Change>;
  }>(response);
  ensure(
    Array.isArray(plan.resource_changes) &&
      Array.isArray(plan.resource_drift) &&
      plan.output_changes,
    "Malformed redacted plan.",
  );
  const operations: string[] = [];
  function show(kind: string, address: string, change: Change, previous?: string) {
    if (!change.importing && !previous && change.actions.join(",") === "no-op") return;
    const text =
      kind +
      " " +
      address +
      " · " +
      change.actions.join(" then ") +
      (previous ? " from " + previous : "") +
      (change.importing ? " (import)" : "");
    ensure(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text), "Unsafe address in saved plan.");
    operations.push(text);
  }
  for (const item of plan.resource_drift)
    show("Drift", item.address, item.change, item.previous_address);
  for (const item of plan.resource_changes)
    show("Resource", item.address, item.change, item.previous_address);
  for (const [name, change] of Object.entries(plan.output_changes)) show("Output", name, change);
  return operations;
}

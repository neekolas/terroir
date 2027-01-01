import { setTimeout as delay } from "node:timers/promises";
import { terraformRelease, terraformReleases } from "../../../../packages/domain/src/terraform.ts";
import {
  MigrationError,
  type Api,
  type Endpoint,
  type Inventory,
  type Resource,
  type Workspace,
} from "./model.ts";

export const unsupportedVersion = "Choose a supported Terraform version.";

// A same-minor update is an explicit migration option. Never interpret a
// source version constraint, a floating alias, or a prerelease as an exact pin.
export function patchUpgrade(version: string) {
  const match = /^(1\.(?:14|15|16|17))\.(0|[1-9]\d*)$/.exec(version);
  if (!match || terraformRelease(version)) return;
  return terraformReleases.find(
    (r) =>
      r.version.startsWith(match[1] + ".") && Number(r.version.split(".")[2]) > Number(match[2]),
  )?.version;
}
const maxPageBytes = 8 * 1024 * 1024;

function https(value: string, base?: URL) {
  const url = URL.canParse(value, base) ? new URL(value, base) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new MigrationError("Use a valid HTTPS URL without credentials or a fragment.");
  return url;
}

function origin(value: string) {
  const url = https(value);
  if (url.pathname !== "/" || url.search)
    throw new MigrationError("Enter the HTTPS origin without a path or query.");
  return url.origin;
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => {});
}

async function read(response: Response, limit: number) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await discard(response);
    throw new MigrationError("Response exceeds the allowed size.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new MigrationError("Missing response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new MigrationError("Response exceeds the allowed size.");
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof MigrationError) throw error;
    throw new MigrationError("Response interrupted. Check connectivity and retry.");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function resource(data: unknown): Resource {
  if (
    !record(data) ||
    typeof data.id !== "string" ||
    !/^[\w.-]+$/.test(data.id) ||
    data.id === "." ||
    data.id === ".." ||
    typeof data.type !== "string" ||
    !record(data.attributes)
  )
    throw new MigrationError("Invalid JSON API resource.");
  return data as Resource;
}

class HttpError extends MigrationError {
  readonly status: number;

  constructor(status: number) {
    super(`Request failed (HTTP ${status}). Check access and host settings.`);
    this.status = status;
  }
}

export function api(
  endpoint: Endpoint,
  fetcher: typeof fetch = fetch,
  artifactHosts: string[] = [],
): Api {
  const host = origin(endpoint.origin);
  const artifacts = new Set([host]);
  if (host === "https://app.terraform.io") artifacts.add("https://archivist.terraform.io");
  if (host === "https://app.eu.terraform.io") artifacts.add("https://archivist.eu.terraform.io");
  for (const value of artifactHosts) {
    if (!value || /[\s/?#@*\\]/.test(value))
      throw new MigrationError("Use host or host:port for each artifact host.");
    artifacts.add(origin("https://" + value));
  }
  const auth = { Authorization: "Bearer " + endpoint.token };
  function route(path: string) {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
      throw new MigrationError("Invalid API path.");
    const url = https(host + "/api/v2" + path);
    if (url.origin !== host || !url.pathname.startsWith("/api/v2/"))
      throw new MigrationError("Invalid API path.");
    return url;
  }

  async function request(url: URL, init: RequestInit) {
    for (let retry = 0; ; retry++) {
      let response: Response;
      try {
        response = await fetcher(url.href, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(
            init.method === "PUT" ||
              !url.pathname.startsWith("/api/v2/") ||
              url.pathname.endsWith("/download")
              ? 12 * 60_000
              : 120_000,
          ),
        });
      } catch {
        throw new MigrationError("Request interrupted. Check connectivity and TLS settings.");
      }
      if (response.status !== 429 || init.method !== "GET" || retry >= 3) return response;
      await discard(response);
      const seconds = Number(response.headers.get("retry-after"));
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
      // HCP limits run lists separately. Await the next window on a 429.
      const fallback = url.pathname.endsWith("/runs") ? 61_000 : 1000 * 2 ** retry;
      await delay(
        Math.min(120_000, seconds > 0 ? seconds * 1000 : reset > 0 ? reset + 500 : fallback),
      );
    }
  }

  async function document(
    url: URL,
    method: "GET" | "POST",
    body?: unknown,
    budget?: { left: number },
  ) {
    const response = await request(url, {
      method,
      headers: { ...auth, "Content-Type": "application/vnd.api+json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      await discard(response);
      throw new HttpError(response.status);
    }
    const raw = await read(response, Math.min(budget?.left ?? maxPageBytes, maxPageBytes));
    if (budget) budget.left -= raw.length;
    try {
      const result = JSON.parse(raw.toString("utf8"));
      if (record(result) && "data" in result) return result;
    } catch {
      // Never expose a server body or a partial JSON parse to the operator.
    }
    throw new MigrationError("Expected a JSON API document.");
  }

  return {
    endpoint,
    async get(path) {
      try {
        return resource((await document(route(path), "GET")).data);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    },
    async post(path, body) {
      return resource((await document(route(path), "POST", body)).data);
    },
    async list(path) {
      const url = route(path);
      const rows: Resource[] = [];
      const seen = new Set<string>();
      const budget = { left: 64 * 1024 * 1024 };
      url.searchParams.set("page[size]", "100");
      for (let page = 1; page <= 1000; page++) {
        url.searchParams.set("page[number]", String(page));
        const { data, meta, links } = await document(url, "GET", undefined, budget);
        if (!Array.isArray(data)) throw new MigrationError("Expected a resource list.");
        for (const item of data) {
          const row = resource(item);
          if (seen.has(row.id))
            throw new MigrationError("Duplicate item in paginated results. Scan again.");
          seen.add(row.id);
          rows.push(row);
        }
        // Keep filters and the authenticated origin fixed. Never follow a server-supplied URL.
        const pagination = record(meta) && record(meta.pagination) ? meta.pagination : {};
        const next = pagination["next-page"];
        if (next == null && !(record(links) && links.next)) {
          if (pagination["total-count"] != null && pagination["total-count"] !== rows.length)
            throw new MigrationError("Incomplete resource list. Scan again.");
          return rows;
        }
        if (!data.length || (next != null && next !== page + 1))
          throw new MigrationError("Unexpected pagination. Scan again.");
      }
      throw new MigrationError("Too many pages in resource list.");
    },
    async download(value, maxBytes) {
      let url = https(value);
      for (let hop = 0; hop <= 3; hop++) {
        if (!artifacts.has(url.origin))
          throw new MigrationError(
            "Unapproved artifact host. Review the storage host before using --artifact-hosts.",
          );
        // Only a direct Terraform API download is authenticated. Signed storage links,
        // including a same-origin redirect issued by Terroir, never receive a token.
        const authenticated =
          !hop &&
          url.origin === host &&
          !url.search &&
          /^\/api\/v2\/state-versions\/[\w.-]+\/download$/.test(url.pathname);
        const response = await request(url, { method: "GET", headers: authenticated ? auth : {} });
        if (response.status === 200) return read(response, maxBytes);
        await discard(response);
        const location = response.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(response.status) || !location)
          throw new HttpError(response.status);
        url = https(location, url);
      }
      throw new MigrationError("Too many redirects downloading state.");
    },
    async upload(value, bytes) {
      const url = https(value);
      if (url.origin !== host)
        throw new MigrationError("Expected a signed upload on the destination host.");
      const response = await request(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
      await discard(response);
      if (!response.ok) throw new HttpError(response.status);
    },
  };
}

function visible(value: unknown) {
  return typeof value === "string" && value.length <= 512 && !/[\p{Cc}\p{Cf}]|:\/\//u.test(value)
    ? value
    : "";
}

function named(row: Resource) {
  const name = visible(row.attributes.name);
  if (!name) throw new MigrationError("Missing or invalid resource name.");
  return { id: row.id, name };
}

async function state(source: Api, row: Resource, ws: Workspace, canRead: unknown) {
  const linked = row.relationships?.["current-state-version"]?.data;
  if (canRead === false) {
    ws.blockers.push("Grant permission to read full state.");
    return;
  }
  const current = await source.get(`/workspaces/${row.id}/current-state-version`);
  if (!current) {
    // A 404 can mean forbidden. Only label a workspace empty with positive evidence.
    if (canRead === true && linked === null && !row.attributes["resource-count"]) {
      const query = new URLSearchParams({
        "filter[organization][name]": source.endpoint.org,
        "filter[workspace][name]": ws.name,
      });
      if (!(await source.list("/state-versions?" + query)).length) return;
    }
    ws.blockers.push("Cannot verify current state. Check read access and pending uploads.");
    return;
  }
  const attrs = current.attributes;
  ws.stateId = current.id;
  if (
    current.type !== "state-versions" ||
    (linked !== undefined && linked?.id !== current.id) ||
    (current.relationships?.workspace?.data && current.relationships.workspace.data.id !== row.id)
  )
    ws.blockers.push("Current state changed or belongs to another workspace. Scan again.");
  if (
    attrs.status !== "finalized" ||
    attrs.intermediate === true ||
    typeof attrs["hosted-state-download-url"] !== "string" ||
    !attrs["hosted-state-download-url"]
  )
    ws.blockers.push("Current raw state is unavailable or unfinished.");
  if (typeof attrs.serial === "number" && Number.isSafeInteger(attrs.serial) && attrs.serial >= 0)
    ws.serial = attrs.serial;
  else ws.blockers.push("Current state has no valid serial.");
  if (typeof attrs.size === "number" && Number.isSafeInteger(attrs.size) && attrs.size >= 0)
    ws.bytes = attrs.size;
}

async function inspect(source: Api, row: Resource, projectIds: Set<string>) {
  const attrs = row.attributes;
  const perms = record(attrs.permissions) ? attrs.permissions : {};
  const mode =
    attrs["execution-mode"] ??
    (typeof attrs.operations === "boolean" ? (attrs.operations ? "remote" : "local") : null);
  const ws: Workspace = {
    ...named(row),
    projectId: visible(row.relationships?.project?.data?.id),
    version: visible(attrs["terraform-version"]),
    mode: mode === "local" ? "local" : "remote",
    directory: visible(attrs["working-directory"]),
    stateId: null,
    warnings: [],
    blockers: [],
  };
  const { warnings, blockers } = ws;
  if (perms["can-read-run"] === false) blockers.push("Grant permission to read workspace runs.");
  if (perms["can-read-state-versions"] === undefined)
    blockers.push("Verify full state read permission before transfer.");
  if (!projectIds.has(ws.projectId))
    blockers.push("Grant access to the source project and scan again.");
  if (!terraformRelease(ws.version)) blockers.push(unsupportedVersion);
  if ((mode !== "local" && mode !== "remote") || attrs["agent-pool-id"])
    blockers.push("Select a supported execution mode. Agent pools cannot be copied.");
  if (
    (attrs["working-directory"] != null && attrs["working-directory"] !== ws.directory) ||
    /^(?:\/|[a-z]:)|\\/i.test(ws.directory) ||
    ws.directory.split("/").includes("..")
  )
    blockers.push("Working directory must stay inside the configuration.");
  if (attrs.locked) blockers.push("Resolve the source lock before migration.");
  if (perms["can-lock"] === false && !attrs.locked)
    blockers.push("Grant permission to lock this workspace.");
  if (attrs["vcs-repo"]) warnings.push("Replace the VCS connection and pause source triggers.");
  if (attrs["auto-apply"] || attrs["auto-apply-run-trigger"])
    warnings.push("Auto-apply will stay disabled.");
  if (
    attrs["global-remote-state"] ||
    attrs["project-remote-state"] ||
    row.relationships?.["remote-state-consumers"]?.data
  )
    warnings.push("Review downstream references and reconfigure state sharing.");
  const pending = await source
    .list(`/workspaces/${row.id}/runs?filter[status_group]=non_final`)
    .catch(() => null);
  const runId = row.relationships?.["current-run"]?.data?.id;
  if (!pending) warnings.push("Could not inspect queued runs. Verify the source is idle.");
  if (pending?.length) blockers.push("Resolve pending runs before cutover.");
  else if (runId) {
    const run = await source.get("/runs/" + encodeURIComponent(runId)).catch(() => null);
    const status = run?.attributes.status;
    if (!status || status === "errored" || status === "force_canceled")
      warnings.push("Verify the latest run and resolve any failed state uploads.");
    else if (!["applied", "planned_and_finished", "discarded", "canceled"].includes(String(status)))
      warnings.push("Check the latest run before cutover.");
  }
  try {
    await state(source, row, ws, perms["can-read-state-versions"]);
  } catch {
    blockers.push("Could not verify state. Check access and scan again.");
  }
  const vars =
    perms["can-read-variable"] === false
      ? null
      : await source.list(`/workspaces/${row.id}/vars`).catch(() => null);
  if (!vars) warnings.push("Could not inspect workspace variables. Review them before cutover.");
  else if (vars.length) {
    const sensitive = vars.filter((item) => item.attributes.sensitive === true);
    const keys = sensitive.map((item) => visible(item.attributes.key)).filter(Boolean);
    if (sensitive.length)
      warnings.push(
        `Re-enter ${sensitive.length} sensitive variable(s)${keys.length ? " (" + keys.join(", ") + ")" : ""}.`,
      );
    if (vars.length > sensitive.length)
      warnings.push("Recreate workspace variables before planning.");
  }
  return ws;
}

export async function inventory(source: Api): Promise<Inventory> {
  const org = "/organizations/" + encodeURIComponent(source.endpoint.org);
  const organization = await source.get(org);
  if (!organization) throw new MigrationError("Organization not found or access denied.");
  const defaultId = organization.relationships?.["default-project"]?.data?.id;
  const projects = (await source.list(org + "/projects")).map((row) => ({
    ...named(row),
    isDefault: row.id === defaultId,
  }));
  const projectIds = new Set(projects.map((p) => p.id));
  const warnings = [
    "Verify that the account can see all selected projects and workspaces.",
    "Review inherited variable sets, permissions, triggers and cross-workspace references before cutover.",
  ];
  if (!defaultId) {
    const existing = projects.find((p) => p.name.toLowerCase() === "default project");
    if (existing) {
      existing.isDefault = true;
      warnings.push(
        "The source omitted its default project ID. Review the mapping of “Default Project” to Terroir’s existing default project before saving.",
      );
    }
  }
  const teams = await source
    .list(org + "/teams")
    .then((rows) => rows.map(named))
    .catch(() => {
      warnings.push("Could not list teams. Check team visibility.");
      return [];
    });
  const workspaces: Workspace[] = [];
  for (const row of await source.list(org + "/workspaces")) {
    workspaces.push(await inspect(source, row, projectIds));
  }
  return { projects, teams, workspaces, warnings };
}

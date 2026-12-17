import { createContext, useContext, useEffect, useState } from "react";
import { createCollection, localOnlyCollectionOptions, useLiveQuery, eq } from "@tanstack/react-db";

type OrganizationRole = "owner" | "admin" | "member";
export type Session = {
  principal: {
    name: string;
    email?: string;
    id: string;
    owner: boolean;
    orgRole?: OrganizationRole;
  };
  organization: string;
  bootstrap: "local" | "cutover";
};
export type Resource = {
  id: string;
  type: string;
  attributes: {
    name: string;
    description?: string;
    status?: string;
    "org-role"?: OrganizationRole;
    "drift-status"?: string;
    "current-run-status"?: string;
    "setting-overwrites"?: Record<string, boolean>;
    message?: string;
    locked?: boolean;
    permissions?: Record<string, boolean>;
    actions?: Record<string, boolean>;
    "created-at"?: string;
    "updated-at"?: string;
    "tag-names"?: string[];
    "iac-managed"?: boolean;
    "execution-mode"?: string;
    "terraform-version"?: string;
    "working-directory"?: string;
    "auto-apply"?: boolean;
    "speculative-enabled"?: boolean;
    "allow-destroy-plan"?: boolean;
    "resource-count"?: number;
    "global-remote-state"?: boolean;
    "project-remote-state"?: boolean;
    "default-execution-mode"?: string;
    "failure-reason"?: string;
    "receipt-id"?: string;
    adoptable?: boolean;
    "logs-incomplete"?: boolean;
    serial?: number;
    lineage?: string;
    size?: number;
    sha256?: string;
    "marker-pending"?: boolean;
    "hosted-state-download-url"?: string;
    "log-read-url"?: string;
    "plan-only"?: boolean;
    "is-destroy"?: boolean;
    "approval-required-comment"?: boolean;
    "decision-deadline"?: string;
    "drifted-resource-count"?: number;
    "drifted-resources"?: { address: string; type: string; actions: string[] }[];
    recovery?: {
      receiptId: string;
      headId: string | null;
      stopped: boolean;
      reconciled?: boolean;
      retryId?: string;
      expiresAt?: number;
    };
    category?: string;
    key?: string;
    value?: unknown;
    sensitive?: boolean;
    hcl?: boolean;
    source?: string;
    "source-name"?: string;
    priority?: boolean;
    global?: boolean;
    email?: string;
    access?: string;
    token?: string;
    "expired-at"?: string;
    [key: string]: unknown;
  };
  relationships?: Record<string, { data: { id: string } | { id: string }[] | null }>;
};
export type Envelope<T = Resource> = {
  data: T;
  included?: Resource[];
  meta?: { pagination?: { "next-page"?: number | null } };
};
export const rels = (item: Resource | undefined, key: string) => {
  const links = item?.relationships?.[key]?.data;
  return links ? (Array.isArray(links) ? links.map((link) => link.id) : [links.id]) : [];
};
export const rel = (item: Resource | undefined, key: string) => rels(item, key)[0];
export const ref = (type: string, id: string) => ({ data: { type, id } });
export const body = (type: string, attributes: object, relationships?: object, id?: string) => ({
  data: { type, attributes, relationships, id },
});
export const org = (session: Session) =>
  "/v2/organizations/" + encodeURIComponent(session.organization);
export const ws = (id: string) => "/v2/workspaces/" + id;
export const text = (f: FormData, name: string) => String(f.get(name) ?? "").trim();
export const matches = (q: string, ...values: unknown[]) =>
  values.join(" ").toLowerCase().includes(q.trim().toLowerCase());
export const message = (e: unknown) =>
  e instanceof TypeError
    ? "Connection lost. Check the current status before resubmitting."
    : e instanceof SyntaxError
      ? "Invalid response or JSON. Check the values and try again."
      : e instanceof Error
        ? e.message
        : "Request failed.";
export function when(iso?: string | null) {
  return iso
    ? new Date(iso).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "—";
}
const changes = new EventTarget();
export const refresh = () => changes.dispatchEvent(new Event("change"));
export class Failure extends Error {
  constructor(
    public status: number,
    description?: string,
  ) {
    super(
      description && !/\b(TanStack|\w+DO|D1|R2|workerd|KEK)\b|\/signed\//i.test(description)
        ? description
        : ((
            {
              401: "Your session expired. Reload to sign in.",
              403: "You do not have permission for this action.",
              404: "This resource was removed or is unavailable.",
              409: "Conflict. Refresh and try again.",
            } as Record<number, string>
          )[status] ?? "Request failed (" + status + ")."),
    );
  }
}
export async function api<T = Envelope>(
  path: string,
  method = "GET",
  payload?: unknown,
  signal?: AbortSignal,
  key?: string,
): Promise<T> {
  const res = await fetch("/api/internal" + path, {
    signal,
    method,
    redirect: "error",
    cache: "no-store",
    headers:
      payload === undefined
        ? {}
        : {
            ...(key ? { "Idempotency-Key": key } : {}),
            "Content-Type": path.startsWith("/v2/")
              ? "application/vnd.api+json"
              : "application/json",
          },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  const result = raw && res.headers.get("content-type")?.includes("json") ? JSON.parse(raw) : null;
  if (!res.ok) {
    if (res.status === 401) changes.dispatchEvent(new Event("expired"));
    // A role may have changed with an action dialog still open. Refresh reads
    // on denial but never retry the mutation.
    if (res.status === 403 && method !== "GET") refresh();
    throw new Failure(
      res.status,
      res.status >= 500
        ? undefined
        : (result?.errors?.[0]?.detail ?? result?.errors?.[0]?.title ?? result?.message),
    );
  }
  if (!result && method === "GET") throw new Failure(401);
  return result;
}
async function list(path: string, limit: number, signal: AbortSignal) {
  const rows: Resource[] = [];
  let page = 1;
  while (page) {
    const response: Envelope<Resource[]> = await api(
      path + (path.includes("?") ? "&" : "?") + "page[size]=100&page[number]=" + page,
      "GET",
      undefined,
      signal,
    );
    if (response.included && path.endsWith("?include=current-run")) {
      const statuses = new Map(response.included.map((run) => [run.id, run.attributes.status]));
      for (const row of response.data)
        row.attributes["current-run-status"] = statuses.get(rel(row, "current-run"));
    }
    rows.push(...response.data);
    const next = response.meta?.pagination?.["next-page"];
    if (!next || next <= page) break;
    if (page >= limit) return { rows, more: true };
    page = next;
  }
  return { rows, more: false };
}

type Result<T> = { path: string; data?: T; error?: string; status?: number; more?: boolean };
export function useRead<T = Envelope>(path: string, pages: number | false = false, interval = 0) {
  const [state, set] = useState<Result<T>>({ path });
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let busy = false,
      again = false;
    // Never let a slow snapshot replace a newer one. Coalesce invalidations in flight.
    async function load() {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const collection = pages ? await list(path, pages, controller.signal) : undefined;
        const data = collection
          ? (collection.rows as T)
          : await api<T>(path, "GET", undefined, controller.signal);
        if (!controller.signal.aborted) set({ path, data, more: collection?.more });
      } catch (e) {
        if (!controller.signal.aborted)
          set({ path, error: message(e), status: e instanceof Failure ? e.status : undefined });
      } finally {
        busy = false;
        if (again && !controller.signal.aborted) {
          again = false;
          void load();
        }
      }
    }
    void load();
    changes.addEventListener("change", load);
    const timer = interval ? setInterval(load, interval) : undefined;
    return () => {
      controller.abort();
      changes.removeEventListener("change", load);
      clearInterval(timer);
    };
  }, [path, pages, interval]);
  return path && state.path === path ? state : { path };
}
export const useList = (path: string, pages = Infinity) => useRead<Resource[]>(path, pages);

export function useSync() {
  const [status, set] = useState("Connecting");
  useEffect(() => {
    let stopped = false,
      socket: WebSocket,
      timer: number,
      throttle: number | undefined,
      delay = 1000;
    function expired() {
      stopped = true;
      socket?.close();
      set("Access changed");
    }
    function connect() {
      if (stopped) return;
      socket = new WebSocket("/ws/org");
      socket.onopen = () => {
        delay = 1000;
        set("Live");
      };
      socket.onmessage = (event) => {
        if (event.data === "pong") return;
        // Every event is an invalidation, including gaps and reconnects.
        throttle ??= window.setTimeout(() => {
          throttle = undefined;
          refresh();
        }, 200);
      };
      socket.onclose = (event) => {
        if (stopped) return;
        if (event.code === 4003) {
          expired();
          return;
        }
        set("Reconnecting");
        timer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    const poll = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      if (!stopped) refresh();
    }, 30000);
    window.addEventListener("focus", refresh);
    changes.addEventListener("expired", expired);
    return () => {
      stopped = true;
      socket.close();
      clearTimeout(timer);
      clearTimeout(throttle);
      clearInterval(poll);
      window.removeEventListener("focus", refresh);
      changes.removeEventListener("expired", expired);
    };
  }, []);
  return status;
}

function directoryStore() {
  const workspaces = createCollection(
    localOnlyCollectionOptions<Resource & { projectId: string }>({ getKey: (item) => item.id }),
  );
  const projects = createCollection(
    localOnlyCollectionOptions<Resource>({ getKey: (item) => item.id }),
  );
  return { workspaces, projects };
}
export function useDirectory(session: Session) {
  const organization = useRead(org(session));
  // Fetch at most the current run per workspace. The organization history can be much larger.
  const work = useList(
    org(session) + "/workspaces" + (session.principal.owner ? "?include=current-run" : ""),
  );
  const projects = useList(org(session) + "/projects");
  const [store] = useState(directoryStore);
  const { data: joined } = useLiveQuery((q) =>
    q
      .from({ w: store.workspaces })
      .leftJoin({ p: store.projects }, ({ w, p }) => eq(w.projectId, p.id))
      .select(({ w, p }) => ({ workspace: w, project: p })),
  );
  useEffect(() => {
    function replace<T extends Resource>(
      table: {
        keys(): IterableIterator<string | number>;
        has(key: string): boolean;
        get(key: string): T | undefined;
        delete(key: string): unknown;
        insert(row: T): unknown;
        update(key: string, fn: (row: T) => void): unknown;
      },
      rows: T[],
    ) {
      const ids = new Set(rows.map((r) => r.id));
      for (const id of table.keys()) if (!ids.has(String(id))) table.delete(String(id));
      for (const row of rows) {
        if (!table.has(row.id)) table.insert(row);
        else if (JSON.stringify(table.get(row.id)) !== JSON.stringify(row))
          table.update(row.id, (draft) => {
            Object.assign(draft, row);
          });
      }
    }
    replace(store.projects, projects.data ?? []);
    replace<Resource & { projectId: string }>(
      store.workspaces,
      (work.data ?? []).map((w) => ({ ...w, projectId: rel(w, "project") ?? "" })),
    );
  }, [store, work.data, projects.data]);
  return {
    session,
    organization: organization.data?.data,
    projects: projects.data ?? [],
    workspaces: work.data ? joined.map((row) => ({ ...row.workspace, project: row.project })) : [],
    error: work.error ?? projects.error,
    loading: !work.data || !projects.data,
  };
}
export const Directory = createContext<ReturnType<typeof useDirectory> | null>(null);
export const useOrg = () => useContext(Directory)!;

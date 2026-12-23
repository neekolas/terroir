import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  initialSync,
  readTransition,
  syncFrame,
  transition,
  type ReadState,
  type SyncEvent,
  type SyncState,
} from "./sync";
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
export function sessionKey({ organization, principal }: Session) {
  return JSON.stringify([organization, principal.id, principal.owner, principal.orgRole]);
}
// Who acted, and the name of the agent that acted for them.
export type Actor = { name: string; agent?: string };
export type Resource = {
  id: string;
  type: string;
  attributes: {
    name: string;
    revision?: number;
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
    "groups-managed"?: boolean;
    "members-managed"?: boolean;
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
    "started-by"?: Actor;
    decisions?: { action: string; by: Actor; comment?: string }[];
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
type Validator = { tag?: string; data?: unknown };
type RequestOptions = { signal?: AbortSignal; key?: string; prior?: Validator };
export async function api<T = Envelope>(
  path: string,
  method = "GET",
  payload?: unknown,
  { signal, key, prior }: RequestOptions = {},
): Promise<T> {
  const headers = new Headers();
  if (prior?.tag) headers.set("If-None-Match", prior.tag);
  if (key) headers.set("Idempotency-Key", key);
  if (payload !== undefined)
    headers.set(
      "Content-Type",
      path.startsWith("/v2/") ? "application/vnd.api+json" : "application/json",
    );
  const res = await fetch("/api/internal" + path, {
    signal,
    method,
    redirect: "error",
    cache: "no-store",
    headers,
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || (path === "/session" && res.status === 403))
    changes.dispatchEvent(new Event("expired"));
  if (res.status === 304 && prior?.tag) return prior.data as T;
  const raw = await res.text();
  const result = raw && res.headers.get("content-type")?.includes("json") ? JSON.parse(raw) : null;
  if (!res.ok) {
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
  if (!result && method === "GET") {
    if (path === "/session") changes.dispatchEvent(new Event("expired"));
    throw new Failure(401);
  }
  if (prior) {
    prior.tag = res.headers.get("etag") ?? undefined;
    prior.data = prior.tag ? result : undefined;
  }
  return result;
}
async function list(path: string, limit: number, signal: AbortSignal, pages: Validator[]) {
  const rows: Resource[] = [];
  let page = 1;
  while (page) {
    const response: Envelope<Resource[]> = await api(
      path + (path.includes("?") ? "&" : "?") + "page[size]=100&page[number]=" + page,
      "GET",
      undefined,
      { signal, prior: (pages[page - 1] ??= {}) },
    );
    if (response.included && path.endsWith("?include=current-run")) {
      const statuses = new Map(response.included.map((run) => [run.id, run.attributes.status]));
      for (const row of response.data)
        row.attributes["current-run-status"] = statuses.get(rel(row, "current-run"));
    }
    rows.push(...response.data);
    const next = response.meta?.pagination?.["next-page"];
    if (!next || next <= page) {
      pages.length = page;
      break;
    }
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
    // Only the current subscription owns these validators. Never share them
    // between paths, sessions or generations, or keep them after a failed read.
    const validators: Validator[] = [];
    let phase: ReadState = "idle";
    function load() {
      const next = readTransition(phase, "refresh");
      phase = next.state;
      if (next.start) void request();
    }
    async function request() {
      let result: Result<T>;
      try {
        const collection = pages
          ? await list(path, pages, controller.signal, validators)
          : undefined;
        const data = collection
          ? (collection.rows as T)
          : await api<T>(path, "GET", undefined, { signal: controller.signal });
        result = { path, data, more: collection?.more };
      } catch (e) {
        validators.length = 0;
        result = { path, error: message(e), status: e instanceof Failure ? e.status : undefined };
      }
      // A different identity or role must invalidate a one-time result even
      // if another session check is queued behind this one.
      const required = path === "/session" || "error" in result;
      const next = readTransition(phase, required ? "required" : "success");
      phase = next.state;
      if (next.publish) set(result);
      if (next.start) void request();
    }
    load();
    changes.addEventListener("change", load);
    const timer = interval ? setInterval(() => phase === "idle" && load(), interval) : undefined;
    return () => {
      phase = readTransition(phase, "dispose").state;
      controller.abort();
      changes.removeEventListener("change", load);
      clearInterval(timer);
    };
  }, [path, pages, interval]);
  return path && state.path === path ? state : { path };
}
export const useList = (path: string, pages = Infinity) => useRead<Resource[]>(path, pages);

export function useSync() {
  const [state, set] = useState<SyncState>(initialSync);
  const current = useRef<SyncState>(initialSync);
  // Socket callbacks can arrive before React renders the preceding frame.
  const send = useCallback((event: SyncEvent) => {
    const previous = current.current;
    const next = transition(previous, event);
    current.current = next;
    if (previous !== next) set(next);
    // Replays do nothing. A new generation fetches snapshots on mount.
    return event.type === "change" && next !== previous && previous.generation === next.generation;
  }, []);
  useEffect(() => {
    let socket: WebSocket,
      timer: number,
      throttle: number | undefined,
      delay = 1000;
    function expired() {
      send({ type: "denied" });
      cleanup();
    }
    function connect() {
      socket = new WebSocket("/ws/org");
      // Fall back to HTTP snapshots if the upgrade or first watermark stalls.
      timer = window.setTimeout(() => socket.close(), 5000);
      socket.onmessage = (event) => {
        if (event.data === "pong") return;
        const frame = syncFrame(event.data);
        if (!frame) {
          socket.close();
          return;
        }
        if (frame.type === "resync") {
          clearTimeout(timer);
          delay = 1000;
        }
        if (send(frame)) {
          throttle ??= window.setTimeout(() => {
            throttle = undefined;
            refresh();
          }, 200);
        }
      };
      socket.onclose = (event) => {
        clearTimeout(timer);
        if (event.code === 4003) return expired();
        send({ type: "disconnect" });
        timer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    const poll = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      refresh();
    }, 30000);
    window.addEventListener("focus", refresh);
    changes.addEventListener("expired", expired);
    function cleanup() {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
      clearTimeout(timer);
      clearTimeout(throttle);
      clearInterval(poll);
      window.removeEventListener("focus", refresh);
      changes.removeEventListener("expired", expired);
    }
    return cleanup;
  }, [send]);
  return { state, send };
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
  useEffect(
    () => () => {
      for (const table of [store.workspaces, store.projects]) {
        const keys = Array.from(table.keys());
        if (keys.length) table.delete(keys);
      }
    },
    [store],
  );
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

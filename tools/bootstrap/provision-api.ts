import { randomUUID } from "node:crypto";
import { Halt } from "./errors.ts";
import { digest, ensure } from "./upgrade-api.ts";

interface Result<T> {
  result: T;
  success: boolean;
  result_info?: {
    total_pages?: number;
    page?: number;
    total_count?: number;
    cursor?: string;
    next_page_token?: string;
  };
}

export function cloudflare(token: string) {
  async function call<T>(path: string, method = "GET", body?: unknown) {
    // All paths are relative to a fixed origin. Never follow a redirect or
    // include arbitrary Cloudflare response text in a CLI diagnostic.
    const action = method + " " + path.split("?")[0];
    let status = 0;
    try {
      const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          // Match cf's script API version for independent preview URL settings.
          ...(method === "POST" && path.endsWith("/subdomain")
            ? { "Cloudflare-Workers-Script-Api-Date": "2025-08-01" }
            : {}),
        },
        body: JSON.stringify(body),
      });
      status = response.status;
      // Some deletions confirm without a body.
      if (method === "DELETE" && response.status === 204)
        return { success: true, result: undefined as T };
      if (response.ok) {
        const data = await response.json<Result<T>>();
        if (data?.success === true && data.result !== undefined) return data;
      }
    } catch {
      /* Non-JSON and interrupted responses leave writes uncertain. */
    }
    if (status === 404 && path.endsWith("/access/organizations"))
      throw new Halt(
        "Zero Trust organization not found. Confirm the account and permissions before configuring login.",
      );
    throw new Halt(
      "Cloudflare " +
        action +
        " failed" +
        (status ? " (HTTP " + status + ")" : "") +
        ". " +
        (status === 403 || status === 401
          ? "Check token scope and expiry."
          : path.endsWith("/workers/subdomain")
            ? "Check the account ID and configure its workers.dev subdomain in Workers & Pages."
            : "Check permissions and account resources before retrying."),
    );
  }
  async function list<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let query = "";
    for (let i = 1; i <= 100; i++) {
      const { result, result_info: info } = await call<T[]>(path + query);
      ensure(Array.isArray(result), "Unexpected Cloudflare inventory response.");
      items.push(...result);
      if (info?.next_page_token) query = "page_token=" + encodeURIComponent(info.next_page_token);
      else if (info?.total_pages && i < info.total_pages) {
        ensure(info.page === i, "Cloudflare inventory pagination changed.");
        query = "page=" + (i + 1);
      } else {
        ensure(
          (info?.total_count ?? 0) <= items.length,
          "Incomplete Cloudflare inventory. Check pagination.",
        );
        return items;
      }
      query = (path.includes("?") ? "&" : "?") + query;
    }
    throw new Halt("Cloudflare inventory exceeded the page limit.");
  }
  return { call, list };
}

export type Cloudflare = ReturnType<typeof cloudflare>;

export async function checkWorkerIdentity(api: Cloudflare, script: string, installationId: string) {
  const { result } = await api.call<{ bindings: { name: string; type: string; text?: string }[] }>(
    script + "/settings",
  );
  ensure(
    result?.bindings?.some(
      (b) =>
        b.type === "plain_text" && b.name === "TERROIR_INSTALL_ID" && b.text === installationId,
    ),
    "Worker installation ID differs. Inspect the account before retrying.",
  );
}

export type Journal = {
  get: (key: string) => string | undefined;
  put: (key: string, value: string) => Promise<void>;
  forget: (...keys: string[]) => Promise<void>;
};

export function database(api: Cloudflare, account: string, id: string) {
  return async (sql: string, ...params: string[]) => {
    const { result } = await api.call<{ success: boolean; results: Record<string, string>[] }[]>(
      "/accounts/" + account + "/d1/database/" + id + "/query",
      "POST",
      { sql, params },
    );
    ensure(
      result.length === 1 && result[0]?.success === true,
      "Could not read the installation record.",
    );
    return result[0].results;
  };
}

type Query = ReturnType<typeof database>;

// The identity includes a full random installation ID. Matching a prefix,
// hostname or database name alone is never proof of ownership.
export async function journal(query: Query, identity: string, create = false) {
  if (create) {
    await query(
      "CREATE TABLE terroir_installation (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)",
    );
    await query("INSERT INTO terroir_installation (key,value) VALUES ('identity',?)", identity);
  }
  const entries = await query(
    "SELECT key,value FROM terroir_installation WHERE key <> 'lease' ORDER BY key",
  );
  const records = new Map(entries.map((v) => [v.key, v.value]));
  ensure(
    records.get("identity") === identity,
    "Cloudflare installation identity changed. Check the selected account, owner, Access and vault.",
  );
  const holder = randomUUID();
  async function lease() {
    const rows = await query(
      `INSERT INTO terroir_installation(key,value,expires)
        SELECT 'lease',?,unixepoch()+1800 WHERE (SELECT COUNT(*) FROM terroir_installation WHERE key <> 'lease')=CAST(? AS INTEGER)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires
        WHERE value=excluded.value OR expires<unixepoch() RETURNING value`,
      holder,
      String(records.size),
    );
    ensure(
      rows.length === 1 && rows[0].value === holder,
      "Another install is active or the reviewed resources changed. Inspect the prior operation before resuming.",
    );
  }
  async function release() {
    await query("DELETE FROM terroir_installation WHERE key='lease' AND value=?", holder);
  }
  async function put(key: string, value: string) {
    ensure(!["identity", "lease"].includes(key), "Invalid installation record key.");
    if (records.has(key)) {
      ensure(
        records.get(key) === value,
        "Installation record changed. Check the account before continuing.",
      );
      return;
    }
    const rows = await query(
      `INSERT INTO terroir_installation(key,value)
      SELECT ?,? FROM terroir_installation WHERE key='lease' AND value=? AND expires>=unixepoch() RETURNING key`,
      key,
      value,
      holder,
    );
    ensure(rows.length === 1, "Lost the installation lease. Inspect resources before resuming.");
    records.set(key, value);
  }
  // Only for a resource that is gone and may be created again.
  async function forget(...keys: string[]) {
    const rows = await query(
      `DELETE FROM terroir_installation WHERE key IN (SELECT value FROM json_each(?)) AND EXISTS
        (SELECT 1 FROM terroir_installation WHERE key='lease' AND value=? AND expires>=unixepoch())
        RETURNING key`,
      JSON.stringify(keys),
      holder,
    );
    ensure(rows.length, "Lost the installation lease. Inspect resources before resuming.");
    for (const key of keys) records.delete(key);
  }
  return {
    get: (key: string) => records.get(key),
    put,
    forget,
    lease,
    release,
    snapshot: digest(JSON.stringify([...records])),
  };
}

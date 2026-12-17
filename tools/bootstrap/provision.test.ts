import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { journal } from "./provision-api.ts";

// A second agent can have an old review open when the first one finishes
// creating resources. A lock alone cannot make that stale review current.
test("only one installer can commit a resource against a reviewed journal", async () => {
  const db = new DatabaseSync(":memory:");
  const query = async (sql: string, ...params: string[]) =>
    db.prepare(sql).all(...params) as Record<string, string>[];
  try {
    const first = await journal(query, "a", true);
    const second = await journal(query, "a");
    await first.lease();
    await expect(second.lease()).rejects.toThrow("Another install");
    await first.put("store", "original");
    await first.release();
    await expect(second.lease()).rejects.toThrow("reviewed resources changed");
    await expect(journal(query, "different installation")).rejects.toThrow("identity changed");
    const fresh = await journal(query, "a");
    expect(fresh.snapshot).not.toBe(second.snapshot);
    expect(fresh.get("store")).toBe("original");
    await fresh.lease();
    await expect(fresh.put("store", "replacement")).rejects.toThrow("record changed");
    // Simulate a process dying and a new agent resuming from its receipt.
    db.exec("UPDATE terroir_installation SET expires = 0 WHERE key='lease'");
    const resumed = await journal(query, "a");
    await resumed.lease();
    await expect(fresh.put("domain", "stale")).rejects.toThrow("Lost the installation lease");
    await fresh.release();
    await resumed.put("domain", "live");
    expect((await journal(query, "a")).get("domain")).toBe("live");
  } finally {
    db.close();
  }
});

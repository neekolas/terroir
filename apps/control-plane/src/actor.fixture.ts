import type { DatabaseSync, SQLInputValue } from "node:sqlite";

// The state of a Durable Object on a real SQLite database. A test calls alarm()
// itself.
export function actorState(db: DatabaseSync) {
  const values = new Map<string, unknown>();
  const background: Promise<unknown>[] = [];
  let alarm: number | null = null;
  const storage = {
    kv: {
      get: (key: string) => structuredClone(values.get(key)),
      put: (key: string, value: unknown) => values.set(key, structuredClone(value)),
      delete: (key: string) => values.delete(key),
    },
    sql: {
      exec(text: string, ...params: SQLInputValue[]) {
        const rows = db.prepare(text).all(...params);
        return { toArray: () => rows };
      },
    },
    transactionSync: (fn: () => unknown) => fn(),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
  };
  const waitUntil = (work: Promise<unknown>) => void background.push(work);
  return {
    ctx: { storage, waitUntil } as unknown as DurableObjectState,
    alarm: () => alarm,
    settled: () => Promise.all(background),
  };
}

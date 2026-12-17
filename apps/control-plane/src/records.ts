import { DurableObject } from "cloudflare:workers";
import type { Env } from "./platform";

export interface Versioned<T> {
  version: number;
  value: T | null;
}
export class Records extends DurableObject<Env> {
  // A tombstone still proves that a writer visited this key.
  protected hasRecord(key: string) {
    return this.ctx.storage.kv.get("record:" + key) !== undefined;
  }
  async readRecord<T>(key: string): Promise<Versioned<T>> {
    return (
      (await this.ctx.storage.get<Versioned<T>>("record:" + key)) ?? { version: 0, value: null }
    );
  }
  async compareAndSet<T>(key: string, expected: number, value: T | null): Promise<boolean> {
    const k = "record:" + key;
    return this.ctx.storage.transaction(async (tx) => {
      const current = await tx.get<Versioned<T>>(k);
      if ((current?.version ?? 0) !== expected) return false;
      await tx.put(k, { version: expected + 1, value });
      return true;
    });
  }
}

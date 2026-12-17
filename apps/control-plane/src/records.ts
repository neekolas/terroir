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
  readRecord<T>(key: string): Versioned<T> {
    return this.ctx.storage.kv.get<Versioned<T>>("record:" + key) ?? { version: 0, value: null };
  }
  compareAndSet<T>(key: string, expected: number, value: T | null): boolean {
    // No yield between the version check and the single write.
    if (this.readRecord<T>(key).version !== expected) return false;
    this.ctx.storage.kv.put("record:" + key, { version: expected + 1, value });
    return true;
  }
}

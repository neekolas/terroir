import type { Phase } from "@terroir-infra/runner-port";
import type { Env } from "../platform";
import { getObject, putObject } from "../artifacts";
import { phaseDone, type RunRecord } from "./model";

interface Chunk extends Record<string, SqlStorageValue> {
  seq: number;
  start: number;
  size: number;
  key: string;
}

export class LogStore {
  constructor(
    private sql: SqlStorage,
    private env: Env,
  ) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS log(phase TEXT,seq INTEGER,start INTEGER,size INTEGER,key TEXT,PRIMARY KEY(phase,seq),UNIQUE(phase,start))",
    );
  }
  private last(phase: Phase) {
    return this.sql
      .exec<Chunk>("SELECT * FROM log WHERE phase=? ORDER BY seq DESC LIMIT 1", phase)
      .toArray()[0];
  }
  async append(read: () => RunRecord, phase: Phase, receiptId: string, chunk: string, seq: number) {
    const r = read();
    if (r.stop || r[phase].id !== receiptId || r[phase].dispatch.stage !== "sent")
      throw new Error("Inactive log writer");
    const prior = this.last(phase);
    const expected = (prior?.seq ?? -1) + 1;
    if (seq < expected) return;
    if (seq !== expected || phaseDone(r, phase) || !chunk) throw new Error("Invalid log sequence");
    const key = "logs/" + r.id + "/" + phase + "/" + seq;
    const bytes = new TextEncoder().encode(chunk.replaceAll("\x02", " ").replaceAll("\x03", " "));
    await putObject(this.env, this.env.ARTIFACTS_BUCKET, key, bytes);
    const latest = read();
    if (latest.stop || phaseDone(latest, phase)) throw new Error("Log already finished");
    this.sql.exec(
      "INSERT OR IGNORE INTO log VALUES(?,?,?,?,?)",
      phase,
      seq,
      prior ? prior.start + prior.size : 1,
      bytes.length,
      key,
    );
  }
  // The offset after the last stored byte. The text starts at offset 1.
  end(phase: Phase) {
    const last = this.last(phase);
    return last ? last.start + last.size : 1;
  }
  // Offsets cover the wire stream, including STX at 0 and ETX after the final byte.
  async read(r: RunRecord, phase: Phase, offset: number, limit: number) {
    const end = this.end(phase);
    const result = new Uint8Array(limit);
    let count = 0;
    if (offset === 0) result[count++] = 2;
    if (offset + count < end && count < limit) {
      const first = this.sql
        .exec<Chunk>(
          "SELECT * FROM log WHERE phase=? AND start<=? ORDER BY start DESC LIMIT 1",
          phase,
          offset + count,
        )
        .one();
      const rows = this.sql
        .exec<Chunk>(
          "SELECT * FROM log WHERE phase=? AND seq>=? AND start<? ORDER BY seq LIMIT 64",
          phase,
          first.seq,
          offset + limit,
        )
        .toArray();
      const parts = await Promise.all(
        rows.map((row) => getObject(this.env, this.env.ARTIFACTS_BUCKET, row.key)),
      );
      for (const [i, row] of rows.entries()) {
        const bytes = parts[i];
        if (!bytes || bytes.length !== row.size) throw new Error("Missing log segment");
        const start = offset + count - row.start;
        const part = bytes.subarray(start, start + limit - count);
        result.set(part, count);
        count += part.length;
      }
    }
    if (count < limit && offset + count === end && phaseDone(r, phase)) result[count++] = 3;
    return result.slice(0, count);
  }
  async expire(runId: string) {
    // The last append can stop between the envelope, body and SQL commit.
    // Enumerate this expired run's private prefix instead of assuming every
    // object has an index row. Restart at the first key after each batch.
    if (!/^run-[a-zA-Z0-9]{16,64}$/.test(runId)) throw Error("Invalid log owner");
    const bucket = this.env.ARTIFACTS_BUCKET;
    const page = await bucket.list({ prefix: "logs/" + runId + "/", limit: 500 });
    if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
    this.sql.exec("DELETE FROM log WHERE rowid IN (SELECT rowid FROM log LIMIT 500)");
    return !page.truncated && !this.last("plan") && !this.last("apply");
  }
}

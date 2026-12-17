import type { Phase } from "@terroir/runner-port";
import type { Env } from "../platform";
import { getObject, putObject, deleteObject } from "../artifacts";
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
    if (r.stop || r[phase].id !== receiptId || !r[phase].dispatched)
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
  // Offsets cover the wire stream, including STX at 0 and ETX after the final byte.
  async read(r: RunRecord, phase: Phase, offset: number, limit: number) {
    const last = this.last(phase);
    const end = last ? last.start + last.size : 1;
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
          "SELECT * FROM log WHERE phase=? AND seq>=? AND start<? ORDER BY seq LIMIT 16",
          phase,
          first.seq,
          offset + limit,
        )
        .toArray();
      for (const row of rows) {
        const bytes = await getObject(this.env, this.env.ARTIFACTS_BUCKET, row.key);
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
  async expire() {
    const rows = this.sql.exec<Chunk>("SELECT * FROM log LIMIT 50").toArray();
    for (const row of rows) {
      await deleteObject(this.env, this.env.ARTIFACTS_BUCKET, row.key);
      this.sql.exec("DELETE FROM log WHERE phase=? AND seq=?", row.phase, row.seq);
    }
    return rows.length < 50;
  }
}

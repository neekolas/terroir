import { createHash } from "node:crypto";
import type { PhaseCommand } from "../../../packages/runner-port/src/index.ts";

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function relay(command: PhaseCommand, secrets: Set<string>) {
  let sequence = 0;
  async function request(kind: string, body?: Uint8Array<ArrayBuffer> | string) {
    const logs = kind === "logs";
    const response = await fetch(command.origin + "/internal/executor/v1/" + kind, {
      method: logs ? "POST" : body === undefined ? "GET" : "PUT",
      headers: {
        authorization: "Bearer " + command.token,
        "x-runner-secret": command.relaySecret,
        ...(logs ? { "x-log-sequence": String(sequence) } : {}),
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw new Error("Runner relay failed");
    return response;
  }

  const tails = new Map<string, string>();
  return {
    async download(kind: string, expected: string) {
      const bytes = new Uint8Array(await (await request(kind)).arrayBuffer());
      if (digest(bytes) !== expected) throw new Error("Artifact digest mismatch");
      return bytes;
    },
    async stage(bytes: Uint8Array<ArrayBuffer>) {
      await request("recovery", bytes);
    },
    async upload(kind: string, bytes: Uint8Array<ArrayBuffer>) {
      const receipt = (await (await request(kind, bytes)).json()) as {
        key: string;
        digest: string;
      };
      if (receipt.digest !== digest(bytes)) throw new Error("Upload digest mismatch");
      return receipt;
    },
    async log(text: string, flush = false, stream = "stdout") {
      // Keep any suffix which could become a split secret after the next read.
      let pending = (tails.get(stream) ?? "") + text.replaceAll("\x02", "").replaceAll("\x03", "");
      let keep = 0;
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (!secret || !pending) continue;
        pending = pending.replaceAll(secret, () => "[sensitive]");
        if (flush) continue;
        for (let i = Math.min(pending.length, secret.length - 1); i > keep; i--) {
          if (pending.endsWith(secret.slice(0, i))) {
            keep = i;
            break;
          }
        }
      }
      let remaining = pending.length - keep;
      while (remaining > 0) {
        let length = Math.min(16_384, remaining);
        if (length < remaining && /[\uD800-\uDBFF]/.test(pending[length - 1])) length--;
        await request("logs", pending.slice(0, length));
        pending = pending.slice(length);
        remaining -= length;
        sequence++;
      }
      tails.set(stream, pending);
    },
  };
}

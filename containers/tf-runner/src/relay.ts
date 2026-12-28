import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { PhaseCommand } from "../../../packages/runner-port/src/index.ts";

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Rewind the same open file on a lost acknowledgement. Never reopen a name
// in the Terraform working directory or buffer a whole checkpoint in memory.
type Checkpoint = { file: FileHandle; size: number };
type Payload = Uint8Array<ArrayBuffer> | Checkpoint;
function checkpointBody({ file, size }: Checkpoint) {
  let at = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const block = new Uint8Array(Math.min(size - at, 256 * 1024));
      const { bytesRead } = await file.read(block, 0, block.length, at);
      if (!bytesRead) throw new Error("Incomplete recovery file");
      at += bytesRead;
      controller.enqueue(block.subarray(0, bytesRead));
      if (at === size) controller.close();
    },
  });
}

export function relay(
  command: Pick<PhaseCommand, "origin" | "token" | "runId" | "relaySecret">,
  secrets: Set<string>,
  signal: AbortSignal,
  logSignal = signal,
) {
  let sequence = 0;
  let logsIncomplete = false;
  async function request(kind: string, body?: Payload, recoveryWindow?: AbortSignal) {
    const logs = kind === "logs";
    const checkpoint = body !== undefined && "file" in body;
    const response = await fetch(command.origin + "/internal/executor/v1/" + kind, {
      method: logs || kind === "preflight" ? "POST" : body === undefined ? "GET" : "PUT",
      headers: {
        authorization: "Bearer " + command.token,
        "x-runner-secret": command.relaySecret,
        ...(checkpoint
          ? { "x-terroir-run": command.runId, "content-length": String(body.size) }
          : {}),
        ...(logs ? { "x-log-sequence": String(sequence) } : {}),
      },
      ...(checkpoint ? { body: checkpointBody(body), duplex: "half" } : { body }),
      redirect: "error",
      signal:
        recoveryWindow ??
        AbortSignal.any([logs ? logSignal : signal, AbortSignal.timeout(logs ? 5_000 : 90_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Runner relay failed");
    }
    return response;
  }

  // The log sequence and recovery content digest are idempotency keys.
  // Never retry dispatch, and never advance a sequence on lost acknowledgement.
  async function deliver(kind: "logs" | "recovery", body: Payload, recoveryWindow?: AbortSignal) {
    const stop = kind === "logs" ? logSignal : (recoveryWindow ?? signal);
    for (let attempt = 0; ; attempt++) {
      try {
        stop.throwIfAborted();
        await request(kind, body, recoveryWindow);
        return;
      } catch (error) {
        if (attempt >= 2 || stop.aborted) throw error;
        await sleep(100 * (attempt + 1), undefined, { signal: stop });
      }
    }
  }

  const tails = new Map<string, string>();
  return {
    get logsIncomplete() {
      return logsIncomplete;
    },
    async preflight() {
      await request("preflight");
    },
    async download(kind: string, expected: string) {
      const bytes = new Uint8Array(await (await request(kind)).arrayBuffer());
      if (digest(bytes) !== expected) throw new Error("Artifact digest mismatch");
      return bytes;
    },
    async stage(file: FileHandle, size: number, force?: AbortSignal) {
      // A graceful interrupt preserves the checkpoint channel. An explicit
      // force or hard deadline ends it, including any pending retry.
      const timeout = AbortSignal.timeout(240_000);
      const window = force ? AbortSignal.any([force, timeout]) : timeout;
      await deliver("recovery", { file, size }, window);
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
      if (logsIncomplete) return;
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
      // Fill the 64 KiB wire budget on large ASCII logs, while keeping
      // every chunk independently decodable by the control plane.
      const split = pending.length - keep;
      const bytes = Buffer.from(pending.slice(0, split));
      for (let offset = 0; offset < bytes.length;) {
        let end = Math.min(offset + 64 * 1024, bytes.length);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        try {
          await deliver("logs", bytes.subarray(offset, end));
        } catch {
          // Drain both pipes even if further delivery is impossible. Losing
          // diagnostics must never signal or terminate a running mutation.
          logsIncomplete = true;
          tails.clear();
          return;
        }
        offset = end;
        sequence++;
      }
      tails.set(stream, pending.slice(split));
    },
  };
}

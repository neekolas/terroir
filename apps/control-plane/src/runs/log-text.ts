import type { Phase } from "@terroir-infra/runner-port";
import { fail, run, type Env, type Principal } from "../platform";
import { authorize, getRun, phaseDone } from "./model";

// One answer fits in the context of an agent. The rest is a cursor away.
const answer = 24 * 1024;
const failureWindow = 64 * 1024;
const longestLine = 2000;
const block = 256 * 1024;
const searchMs = 10_000;
const searchBlocks = 64;
const maxMatches = 50;

const decoder = new TextDecoder();
const newline = 10;

type Log = {
  end: number;
  finished: boolean;
  read(offset: number, limit: number): Promise<Uint8Array>;
};

// Reading a log takes many storage requests. Check the caller again before
// anything is returned.
async function withLog<T>(
  env: Env,
  p: Principal,
  runId: string,
  phase: Phase,
  use: (log: Log) => Promise<T>,
) {
  async function check() {
    const r = await getRun(env, runId);
    await authorize(env, p, "runs:read", r.workspaceId);
    if (phase === "apply" && r.planOnly) fail(404, "A plan-only run has no apply.");
    if (r.expired) fail(410, "The log has expired.");
    return r;
  }
  const r = await check();
  const actor = run(env, runId);
  const result = await use({
    end: await actor.logEnd(phase),
    finished: phaseDone(r, phase),
    read: (offset, limit) => actor.readLog(phase, offset, limit),
  });
  await check();
  return result;
}

async function range(log: Log, from: number, to: number) {
  const bytes = new Uint8Array(to - from);
  for (let n = 0; n < bytes.length;) {
    const part = await log.read(from + n, bytes.length - n);
    if (!part.length) fail(503, "The log is unavailable. Try again.");
    bytes.set(part, n);
    n += part.length;
  }
  return bytes;
}

function position(cursor: string, log: Log, format: RegExp) {
  const [offset, line] = (format.exec(cursor)?.slice(1) ?? []).map(Number);
  if (!(offset >= 1 && offset <= log.end)) fail(422, "Invalid cursor");
  return { offset, line };
}

// The last part of a log, or the part that ends at the cursor.
export function readLogText(env: Env, p: Principal, runId: string, phase: Phase, cursor?: string) {
  return withLog(env, p, runId, phase, async (log) => {
    const to = cursor === undefined ? log.end : position(cursor, log, /^(\d{1,15})$/).offset;
    let from = Math.max(1, to - answer);
    let bytes = await range(log, from, to);
    if (from > 1) {
      const cut = bytes.indexOf(newline) + 1;
      if (cut < bytes.length) {
        bytes = bytes.subarray(cut);
        from += cut;
      }
    }
    return {
      text: decoder.decode(bytes),
      finished: log.finished,
      // Continues with the part before this one.
      cursor: from > 1 ? String(from) : undefined,
    };
  });
}

// Lines that contain the text, with two lines around each, like grep -n -C 2.
export function searchLog(
  env: Env,
  p: Principal,
  runId: string,
  phase: Phase,
  search: string,
  cursor?: string,
) {
  return withLog(env, p, runId, phase, async (log) => {
    const wanted = search.toLowerCase();
    let { offset, line } = position(cursor ?? "1.1", log, /^(\d{1,15})\.(\d{1,15})$/);
    const found: string[] = [];
    let size = 0,
      matches = 0,
      printed = 0,
      trailing = 0;
    let before: string[] = [];
    const show = (n: number, mark: string, text: string) => {
      if (printed && n > printed + 1) found.push("--");
      found.push(n + mark + text.slice(0, longestLine));
      size += Math.min(text.length, longestLine) + 8;
      printed = n;
    };
    // True when this line has to wait for the next answer.
    function take(text: string) {
      const hit = text.toLowerCase().includes(wanted);
      if (size >= answer || (hit && matches === maxMatches)) return true;
      if (hit) {
        before.forEach((earlier, i) => show(line - before.length + i, "-", earlier));
        show(line, ":", text);
        matches++;
        trailing = 2;
        before = [];
      } else if (trailing) {
        show(line, "-", text);
        trailing--;
      } else before = [...before.slice(-1), text];
      line++;
      return false;
    }
    let full = false;
    let reads = 0;
    // A log can have a stored part for each line, so its size does not tell how
    // long a search takes.
    const deadline = Date.now() + searchMs;
    let rest = new Uint8Array();
    while (
      !full &&
      offset + rest.length < log.end &&
      reads++ < searchBlocks &&
      Date.now() < deadline
    ) {
      const next = await log.read(
        offset + rest.length,
        Math.min(block, log.end - offset - rest.length),
      );
      if (!next.length) fail(503, "The log is unavailable. Try again.");
      const bytes = new Uint8Array(rest.length + next.length);
      bytes.set(rest);
      bytes.set(next, rest.length);
      const last = offset + bytes.length === log.end;
      let whole = last ? bytes.length : bytes.lastIndexOf(newline) + 1;
      // A line without an end does not hold up the search.
      if (!whole && bytes.length >= block) whole = bytes.length;
      let start = 0;
      while (start < whole) {
        const found = bytes.indexOf(newline, start);
        const end = found < 0 || found >= whole ? whole : found;
        full = take(decoder.decode(bytes.subarray(start, end)));
        if (full) break;
        start = end + 1;
      }
      start = Math.min(start, whole);
      offset += start;
      rest = bytes.slice(start);
    }
    return {
      text: found.join("\n"),
      matches,
      finished: log.finished,
      // Continues with the next line that was not searched.
      cursor: offset < log.end ? offset + "." + line : undefined,
    };
  });
}

// Terraform prints its errors last, each starting with "Error: ".
export function failureText(env: Env, p: Principal, runId: string, phase: Phase) {
  return withLog(env, p, runId, phase, async (log) => {
    const text = decoder.decode(await range(log, Math.max(1, log.end - failureWindow), log.end));
    const start = text.search(/^(?:│ )?Error: /m);
    return start < 0 ? text.slice(-2048) : text.slice(start, start + answer);
  });
}

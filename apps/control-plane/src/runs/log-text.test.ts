import * as fc from "fast-check";
import { afterEach, expect, test, vi } from "vitest";
import type { Env, Principal } from "../platform";
import { failureText, readLogText, searchLog } from "./log-text";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
let allowed = true;
vi.mock("../identity", () => ({ can: async () => allowed, canContinue: async () => allowed }));

afterEach(() => vi.useRealTimers());

const runId = "run-" + "a".repeat(16);
const agent = { kind: "agent", id: "alex", name: "alex", owner: false } as Principal;
// Offset 0 of a stored log holds a control byte. Storage returns short reads.
function storage(text: string, onRead = () => {}) {
  const bytes = new TextEncoder().encode(text);
  const actor = {
    snapshot: async () => ({ id: runId, workspaceId: "ws-a", status: "applied" }),
    logEnd: async () => bytes.length + 1,
    async readLog(_phase: string, offset: number, limit: number) {
      onRead();
      return bytes.slice(offset - 1, offset - 1 + Math.min(limit, 7000));
    },
  };
  return { RUNS: { getByName: () => actor } } as unknown as Env;
}
const line = fc.oneof(
  fc.constantFrom("Error: denied", "aws_instance.web: Creating…", "", "  │ é漢🙂"),
  fc.string({ maxLength: 40 }).map((s) => s.replaceAll("\n", " ")),
  fc.integer({ min: 1, max: 9000 }).map((n) => "x".repeat(n)),
);
const log = fc.array(line, { maxLength: 60 }).map((lines) => lines.join("\n"));

test("an agent that follows the cursor of a log reads every byte once", async () => {
  await fc.assert(
    fc.asyncProperty(log, async (text) => {
      const env = storage(text);
      const parts: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await readLogText(env, agent, runId, "plan", cursor);
        parts.unshift(page.text);
        cursor = page.cursor;
      } while (cursor);
      expect(parts.join("")).toBe(text);
    }),
  );
});

const searches = fc.constantFrom("ERROR", "aws_", "漢", "xx");
test("a search finds the lines that a plain search of the whole log finds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await fc.assert(
    // A slow search stops early, and its cursor continues with the rest.
    fc.asyncProperty(log, searches, fc.boolean(), async (text, wanted, slow) => {
      const env = storage(text, () => slow && vi.advanceTimersByTime(4000));
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await searchLog(env, agent, runId, "plan", wanted, cursor);
        for (const row of page.text.split("\n")) if (/^\d+:/.test(row)) found.push(row);
        cursor = page.cursor;
      } while (cursor);
      const lines = text.split("\n");
      const expected = lines.flatMap((content, i) =>
        content.toLowerCase().includes(wanted.toLowerCase())
          ? [i + 1 + ":" + content.slice(0, 2000)]
          : [],
      );
      expect(found).toEqual(expected);
    }),
  );
});

test("a failed run shows its first error, however much output follows it", async () => {
  const error = "Error: Invalid ami\n\n  on main.tf line 3\n";
  const text = "Creating…\n".repeat(9000) + error + "after\n".repeat(5000);
  const shown = await failureText(storage(text), agent, runId, "apply");
  expect(shown.startsWith(error)).toBe(true);
});

test("a log is not returned when access ends while it is read", async () => {
  allowed = true;
  const env = storage("secret plans", () => (allowed = false));
  await expect(readLogText(env, agent, runId, "plan")).rejects.toMatchObject({ status: 403 });
  allowed = true;
});

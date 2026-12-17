import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "vitest";

test("an ambiguous upgrade approval fails closed without echoing arguments", () => {
  // Node normally keeps the last flag and includes invalid arguments in parse errors.
  const cli = resolve(import.meta.dirname, "cli.ts");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "upgrade",
      ".",
      "--resume",
      "--approve",
      "run-first",
      "--approve",
      "run-second",
      "--json",
    ],
    { env: {}, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(2);
  expect(result.stdout + result.stderr).not.toMatch(/run-first|run-second/);
  expect(JSON.parse(result.stdout)).toMatchObject({
    phase: "usage",
    nextCommand: "terroir upgrade --help",
  });
});

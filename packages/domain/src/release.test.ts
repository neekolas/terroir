import { expect, test } from "vitest";
import { isNewerRelease, isRelease } from "./release";

const a = "0.0.2-prerelease-0123456";
const b = "0.0.2-prerelease-abcdef0";

test("a prerelease installation upgrades to its stable release but never sideways or back", () => {
  expect(isNewerRelease("0.0.2", a)).toBe(true);
  expect(isNewerRelease(a, "0.0.1")).toBe(true);
  expect(isNewerRelease("0.0.10", "0.0.9")).toBe(true);
  expect(isNewerRelease("0.10.0", "0.9.9")).toBe(true);
  expect(isNewerRelease("1.0.0", "0.10.10")).toBe(true);
  expect(isNewerRelease("0.1.0", a)).toBe(true);
  for (const [next, current] of [
    [a, "0.0.2"],
    [a, b],
    [b, a],
    [a, a],
    ["0.0.1", a],
    ["0.0.2", "0.0.2"],
    ["0.9.9", "0.10.0"],
    ["0.10.10", "1.0.0"],
    [a, "0.1.0"],
  ])
    expect(isNewerRelease(next, current), next + " over " + current).toBe(false);
});

test("only exact published version formats are accepted", () => {
  for (const version of ["0.0.1", "0.1.0", "10.0.2", "1.0.0-prerelease-0123456", a, b])
    expect(isRelease(version)).toBe(true);
  for (const version of [
    "0.0.0",
    "0.0.0-bootstrap",
    "0.01.0",
    "1.0",
    "v1.0.0",
    "0.0.1-prerelease",
    "0.0.1-prerelease-XYZ1234",
    "0.0.1-rc.1",
    "latest",
    a + "\n",
    undefined,
  ])
    expect(isRelease(version)).toBe(false);
});

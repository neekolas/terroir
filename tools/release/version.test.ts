import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import { expect, test } from "vitest";
import { bump, commitFiles, planRelease, workspaceDirectories } from "./version.ts";

// A wrong version cannot be taken back once npm has it.
test("each release counts from the last stable version on npm", () => {
  const commit = "abc1234".padEnd(40, "0");
  const plan = (kind: Parameters<typeof planRelease>[0], versions: string[]) =>
    Object.values(planRelease(kind, commit, versions))
      .join(" ")
      .trim();

  const empty = ["0.0.0-bootstrap", "0.0.0-stage"];
  expect(plan("prerelease", empty)).toBe("0.0.1-prerelease-abc1234");
  expect(plan("patch", empty)).toBe("0.0.1");

  // npm lists versions in no useful order, and prereleases don't count.
  const versions = [...empty, "0.0.9", "0.0.10", "0.0.1", "0.0.11-prerelease-abcdef0"];
  expect(plan("prerelease", versions)).toBe("0.0.11-prerelease-abc1234 0.0.1 0.0.10");
  expect(plan("patch", versions)).toBe("0.0.11 0.0.1 0.0.10");
  expect(plan("minor", versions)).toBe("0.1.0 0.0.1 0.0.10");
  expect(plan("major", versions)).toBe("1.0.0 0.0.1 0.0.10");
});

test("an exact release keeps the actual stable history for verification", () => {
  const commit = "a".repeat(40);
  const versions = ["0.0.0-bootstrap", "0.0.1-prerelease-5577546"];
  expect(planRelease("exact", commit, versions, "0.0.2")).toEqual({
    version: "0.0.2",
    first: "",
    previous: "",
  });
  expect(planRelease("patch", commit, versions, "").version).toBe("0.0.1");
  expect(planRelease("exact", commit, [...versions, "0.0.9", "0.0.2"], "0.0.11")).toEqual({
    version: "0.0.11",
    first: "0.0.2",
    previous: "0.0.9",
  });
});

test("an exact release requires a new stable version and an explicit choice", () => {
  const commit = "a".repeat(40);
  for (const value of ["", "v1.2.3", "0.0.0", "1.2.3-prerelease-abc1234", "1.2.3\nprevious="])
    expect(() => planRelease("exact", commit, [], value)).toThrow(/stable MAJOR/);
  for (const value of ["1.2.9", "1.2.10"])
    expect(() => planRelease("exact", commit, ["1.2.10"], value)).toThrow(/newer stable/);
  for (const kind of ["prerelease", "patch", "minor", "major"] as const)
    expect(() => planRelease(kind, commit, [], "1.2.3")).toThrow(/Only exact/);
});

// Otherwise the next release stops, or leaves a package at the old version.
test("this commit can be released with every workspace package", () => {
  const files = commitFiles("HEAD");
  const packages: { path: string }[] = JSON.parse(
    execFileSync("pnpm", ["-r", "list", "--depth=-1", "--json"], { encoding: "utf8" }),
  );
  const directories = packages.map(({ path }) => relative(process.cwd(), path)).filter(Boolean);
  expect(workspaceDirectories(files).sort()).toEqual(directories.sort());
  expect([...bump(files, "9.9.9").keys()]).toEqual(
    expect.arrayContaining(directories.map((dir) => dir + "/package.json")),
  );
}, 60_000);

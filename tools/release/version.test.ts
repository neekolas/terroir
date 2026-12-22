import { expect, test } from "vitest";
import { planRelease } from "./version.ts";

const commit = "abc1234".padEnd(40, "0");
const plan = (kind: Parameters<typeof planRelease>[0], current: string, ...tags: string[]) => {
  const { action, version, first, previous } = planRelease(kind, current, commit, tags);
  return [action, version, first, previous].join(" ").trim();
};

// A wrong version cannot be taken back once npm has it.
test("each release run publishes or proposes the version that follows the last release", () => {
  // Nothing is released yet and main already holds the first version.
  expect(plan("prerelease", "0.0.1")).toBe("publish 0.0.1-prerelease-abc1234");
  expect(plan("patch", "0.0.1")).toBe("publish 0.0.1");
  expect(plan("minor", "0.0.1")).toBe("propose 0.1.0");

  // Release lists are not in version order, and prereleases don't count.
  const tags = ["v0.0.9", "v0.0.10", "v0.0.1", "v0.0.11-prerelease-abcdef0", "other"];
  const older = " 0.0.1 0.0.10";
  expect(plan("prerelease", "0.0.10", ...tags)).toBe("publish 0.0.11-prerelease-abc1234" + older);
  expect(plan("patch", "0.0.10", ...tags)).toBe("propose 0.0.11" + older);
  expect(plan("minor", "0.0.10", ...tags)).toBe("propose 0.1.0" + older);
  expect(plan("major", "0.0.10", ...tags)).toBe("propose 1.0.0" + older);

  // Merging the pull request publishes it. A run that stopped can start again.
  expect(plan("merged", "0.1.0", ...tags)).toBe("publish 0.1.0" + older);
  expect(plan("minor", "0.1.0", ...tags)).toBe("publish 0.1.0" + older);

  // A repeated run or a hand-edited version must not publish.
  for (const version of ["0.0.10", "0.0.9", "0.0.12", "0.2.0", "2.0.0"])
    expect(() => plan("merged", version, ...tags)).toThrow("does not follow");
});

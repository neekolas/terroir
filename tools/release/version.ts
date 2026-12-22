import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isNewerRelease, isRelease, nextRelease } from "../../packages/domain/src/release.ts";

const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");

export function releaseVersion() {
  const version = read("VERSION").trim();
  assert(isRelease(version), "VERSION must be MAJOR.MINOR.PATCH or a stamped prerelease");
  return version;
}

const kinds = ["prerelease", "patch", "minor", "major", "merged"] as const;
type Kind = (typeof kinds)[number];

// Decide what one workflow run does. The size of a stable release is chosen when
// it is made. Its version reaches main in a pull request, and merging publishes
// it. A prerelease counts from the last release and is never committed.
export function planRelease(kind: Kind, current: string, commit: string, tags: string[]) {
  const released = tags
    .map((tag) => tag.slice(1))
    .filter((version) => isRelease(version) && !version.includes("-"))
    .sort((a, b) => (isNewerRelease(a, b) ? 1 : -1));
  const last = released.at(-1);
  const older = { first: released[0] ?? "", previous: last ?? "" };
  if (kind === "prerelease") {
    const version = `${nextRelease("patch", last)}-prerelease-${commit.slice(0, 7)}`;
    return { action: "publish", version, ...older };
  }
  if (kind === "merged") {
    const sizes = ["patch", "minor", "major"] as const;
    assert(
      sizes.some((size) => nextRelease(size, last) === current),
      `VERSION ${current} does not follow the last release ${last ?? "(none)"}`,
    );
    return { action: "publish", version: current, ...older };
  }
  // main can already hold this version, before the first release or after a
  // run that stopped early. Then there is nothing to propose.
  const version = nextRelease(kind, last);
  return { action: version === current ? "publish" : "propose", version, ...older };
}

export function workspaceDirectories(): string[] {
  const items: { path: string }[] = JSON.parse(
    execFileSync("pnpm", ["-r", "list", "--depth=-1", "--json"], { cwd: repo, encoding: "utf8" }),
  );
  const directories = items.map((item) => relative(repo, item.path)).filter(Boolean);
  assert(directories.includes("apps/cli") && directories.every((dir) => !dir.startsWith("..")));
  return directories;
}

function main() {
  const [command, value, commit, ...rest] = process.argv.slice(2);
  const version = releaseVersion();
  if (command === "plan") {
    assert(
      kinds.includes(value as Kind) && /^[0-9a-f]{40}$/.test(commit ?? "") && !rest.length,
      "Use version.ts plan KIND COMMIT with the released tags on standard input",
    );
    const tags = readFileSync(0, "utf8").split("\n").filter(Boolean);
    for (const [key, item] of Object.entries(planRelease(value as Kind, version, commit, tags)))
      console.log(`${key}=${item}`);
    return;
  }
  assert(
    !commit && (command === "set" ? isRelease(value) : command === "check" && !value),
    "Use pnpm release:check, version.ts plan KIND COMMIT or version.ts set VERSION",
  );
  assert(command === "check" || !version.includes("-"), "Start from a stable VERSION");
  const next = command === "set" ? value : version;
  const updates = new Map<string, string>([["VERSION", next + "\n"]]);
  const bump = (path: string, pattern: RegExp) => {
    const src = read(path);
    const matches = Array.from(src.matchAll(pattern));
    assert(matches.length === 1 && matches[0][1] === version, `Check release pin in ${path}`);
    updates.set(
      path,
      src.replace(pattern, (match) => match.replace(version, next)),
    );
  };
  for (const dir of workspaceDirectories()) {
    const path = dir + "/package.json";
    const pkg = JSON.parse(read(path));
    assert.match(pkg.name, /^@terroir-infra\/[a-z0-9-]+$/);
    assert.equal(pkg.version, version, path + " disagrees with VERSION");
    assert(
      !pkg.private && pkg.publishConfig?.access === "public",
      "Check publishing config in " + path,
    );
    assert(
      pkg.repository?.url?.endsWith("github.com/neekolas/terroir.git") &&
        pkg.repository.directory === dir,
      "Check repository metadata in " + path,
    );
    assert(
      pkg.files?.length &&
        !pkg.files.some((name: string) => [".", "*", "**", "**/*"].includes(name)),
      "Expected explicit files in " + path,
    );
    bump(path, /^\s*"version":\s*"([^"]+)"/gm);
  }
  bump("infra/bootstrap/release.tf", /^\s*terroir_version\s*=\s*"([^"]+)"/gm);

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const docs = git(
    "ls-files",
    "-z",
    "--",
    "README.md",
    "actions/README.md",
    "apps/cli/README.md",
    "apps/docs/README.md",
    "docs/architecture/07-bootstrap-and-terraform-module.md",
    "apps/docs/src/content/docs",
    "infra",
  );
  for (const path of docs.split("\0").filter((name) => /\.mdx?$/.test(name))) {
    const src = read(path);
    const changed = src.replace(
      /@terroir-infra\/cli@(\d+\.\d+\.\d+(?:-[\w-]+)?)/g,
      (_, pin: string) => {
        assert.equal(pin, version, "Stale CLI version in " + path);
        return "@terroir-infra/cli@" + next;
      },
    );
    if (changed !== src) updates.set(path, changed);
  }
  if (command === "check") {
    console.log(`Release pins agree at ${version}.`);
    return;
  }
  // Validate everything before editing. Packaging reads the index.
  const paths = [...updates.keys()];
  assert(
    !git("status", "--porcelain", "--", ...paths),
    "Commit pending release file changes first",
  );
  for (const [path, content] of updates) writeFileSync(resolve(repo, path), content);
  git("add", "--", ...paths);
}

if (import.meta.main) main();

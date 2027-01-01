import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isNewerRelease, isRelease, nextRelease } from "../../packages/domain/src/release.ts";

const repo = resolve(import.meta.dirname, "../..");

export function releaseVersion() {
  const version = readFileSync(resolve(repo, "VERSION"), "utf8").trim();
  assert(isRelease(version), "VERSION must be MAJOR.MINOR.PATCH or a stamped prerelease");
  return version;
}

// npm decides which version comes next. Only a complete answer counts, because
// "no release yet" would start again at the first version.
export async function publishedVersions() {
  const response = await fetch("https://registry.npmjs.org/@terroir-infra%2fcli");
  assert.equal(response.status, 200, "npm did not list the published versions");
  const body = (await response.json()) as {
    versions: Record<string, unknown>;
    "dist-tags": Record<string, string>;
  };
  const versions = Object.keys(body.versions);
  assert(versions.length, "npm did not list the published versions");
  return { versions, next: body["dist-tags"].next };
}

// Stable versions, oldest first. This leaves out the 0.0.0 placeholders.
export function stableVersions(versions: string[]) {
  return versions
    .filter((version) => isRelease(version) && !version.includes("-"))
    .sort((a, b) => (isNewerRelease(a, b) ? 1 : -1));
}

const kinds = ["prerelease", "patch", "minor", "major", "exact"] as const;
type Kind = (typeof kinds)[number];

export function planRelease(kind: Kind, commit: string, versions: string[], requested = "") {
  const stable = stableVersions(versions);
  const previous = stable.at(-1);
  let version: string;
  if (kind === "exact") {
    assert(isRelease(requested) && !requested.includes("-"), "Specify a stable MAJOR.MINOR.PATCH");
    assert(!previous || isNewerRelease(requested, previous), "Choose a newer stable version");
    version = requested;
  } else {
    assert(!requested, "Only exact releases accept a version");
    version =
      kind === "prerelease"
        ? `${nextRelease("patch", previous)}-prerelease-${commit.slice(0, 7)}`
        : nextRelease(kind, previous);
  }
  return { version, first: stable[0] ?? "", previous: previous ?? "" };
}

// The files of one commit, read from Git without checking them out.
export function commitFiles(commit: string, cwd = repo) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 48 * 1024 * 1024 });
  return {
    paths: git("ls-tree", "-r", "-z", "--name-only", commit).split("\0").filter(Boolean),
    read: (path: string) => git("show", `${commit}:${path}`),
  };
}
type Files = ReturnType<typeof commitFiles>;

// The folders that pnpm-workspace.yaml selects.
export function workspaceDirectories({ paths }: Pick<Files, "paths"> = commitFiles("HEAD")) {
  return paths
    .filter((path) => /^(apps|packages|actions|containers)\/[^/]+\/package\.json$/.test(path))
    .map((path) => path.slice(0, -"/package.json".length));
}

// Returns the content of every file that must change to release `next`.
export function bump(files: Files, next: string) {
  const version = files.read("VERSION").trim();
  assert(isRelease(version) && !version.includes("-"), "Start from a stable VERSION");
  const updates = new Map([["VERSION", next + "\n"]]);
  const pin = (path: string, pattern: RegExp) => {
    const src = files.read(path);
    const matches = Array.from(src.matchAll(pattern));
    assert(matches.length === 1 && matches[0][1] === version, `Check release pin in ${path}`);
    updates.set(
      path,
      src.replace(pattern, (match) => match.replace(version, next)),
    );
  };
  for (const dir of workspaceDirectories(files)) {
    const path = dir + "/package.json";
    const pkg = JSON.parse(files.read(path));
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
    pin(path, /^\s*"version":\s*"([^"]+)"/gm);
  }
  pin("infra/bootstrap/release.tf", /^\s*terroir_version\s*=\s*"([^"]+)"/gm);

  const docs =
    /^(README\.md|(actions|apps\/cli|apps\/docs)\/README\.md|docs\/architecture\/07-bootstrap-and-terraform-module\.md|(apps\/docs\/src\/content\/docs|infra)\/.*\.mdx?)$/;
  for (const path of files.paths.filter((name) => docs.test(name))) {
    const src = files.read(path);
    const changed = src.replace(
      /@terroir-infra\/cli@(\d+\.\d+\.\d+(?:-[\w-]+)?)/g,
      (_, found: string) => {
        assert.equal(found, version, "Stale CLI version in " + path);
        return "@terroir-infra/cli@" + next;
      },
    );
    if (changed !== src) updates.set(path, changed);
  }
  return updates;
}

async function main() {
  const [command, value, commit, ...rest] = process.argv.slice(2);
  if (command === "plan" && kinds.includes(value as Kind) && commit && rest.length <= 1) {
    assert.match(commit, /^[0-9a-f]{40}$/);
    const { versions } = await publishedVersions();
    for (const [key, item] of Object.entries(planRelease(value as Kind, commit, versions, rest[0])))
      console.log(`${key}=${item}`);
    return;
  }
  const head = commitFiles("HEAD");
  if (command === "check" && !value) {
    const version = head.read("VERSION").trim();
    bump(head, version);
    console.log(`Release pins agree at ${version}.`);
    return;
  }
  assert(
    command === "set" && isRelease(value) && !commit,
    "Use version.ts plan KIND COMMIT [VERSION], version.ts set VERSION or version.ts check",
  );
  const updates = bump(head, value);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  assert(
    !git("status", "--porcelain", "--", ...updates.keys()),
    "Commit pending release file changes first",
  );
  for (const [path, content] of updates) writeFileSync(resolve(repo, path), content);
  // Packaging reads the index.
  git("add", "--", ...updates.keys());
}

if (import.meta.main) await main();

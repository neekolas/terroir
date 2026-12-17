import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(repo, path), "utf8");

export function releaseVersion() {
  const version = read("VERSION").trim();
  assert.match(version, /^0\.0\.[1-9]\d*$/, "VERSION must be an incremental 0.0.N");
  assert(Number.isSafeInteger(Number(version.slice(4)) + 1), "VERSION out of range");
  return version;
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
  const [command, ...rest] = process.argv.slice(2);
  assert(
    ["check", "bump"].includes(command) && !rest.length,
    "Use pnpm release:check or pnpm release:bump",
  );
  const version = releaseVersion();
  const next = "0.0." + (Number(version.slice(4)) + 1);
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
    const changed = src.replace(/@terroir-infra\/cli@(\d+\.\d+\.\d+)\b/g, (_, pin: string) => {
      assert.equal(pin, version, "Stale CLI version in " + path);
      return "@terroir-infra/cli@" + next;
    });
    if (changed !== src) updates.set(path, changed);
  }
  if (command === "check") {
    console.log(`Release pins agree at ${version}.`);
    return;
  }
  // Validate everything before editing and leave staging to the maintainer.
  const paths = [...updates.keys()];
  assert(
    !git("status", "--porcelain", "--", ...paths),
    "Commit pending release file changes first",
  );
  for (const [path, content] of updates) writeFileSync(resolve(repo, path), content);
  process.stdout.write(git("diff", "--", ...paths));
}

if (import.meta.main) main();

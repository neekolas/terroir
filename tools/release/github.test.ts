import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createRelease, createTag, moveMain, type Release } from "./github.ts";

// Answers the GitHub API from a real bare repository, so Git decides which
// trees, parents and ref updates are valid.
const stub = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const root = process.env.GH_STUB;
const env = { ...process.env, GIT_INDEX_FILE: root + "/index" };
const git = (args, input) =>
  execFileSync("git", args, { cwd: root + "/origin.git", env, input, encoding: "utf8" }).trim();
const state = JSON.parse(readFileSync(root + "/state.json", "utf8"));
const save = () => writeFileSync(root + "/state.json", JSON.stringify(state));
const args = process.argv.slice(2);
if (args[0] === "release") {
  state.releases.push({ tag_name: args[2], draft: false, args });
  save();
  process.exit();
}
const path = args[1].replace("repos/o/r/", "");
const body = args.includes("--input") && JSON.parse(readFileSync(0, "utf8"));
const answer = () => {
  if (path === "git/trees") {
    git(["read-tree", body.base_tree]);
    for (const { path, mode, content } of body.tree) {
      const blob = git(["hash-object", "-w", "--stdin"], content);
      git(["update-index", "--add", "--cacheinfo", [mode, blob, path].join()]);
    }
    return { sha: git(["write-tree"]) };
  }
  if (path === "git/commits") {
    const parents = body.parents.flatMap((sha) => ["-p", sha]);
    return { sha: git(["commit-tree", body.tree, ...parents, "-m", body.message]) };
  }
  if (path === "git/refs") {
    // GitHub refuses this token a ref whose workflow files no branch has.
    const workflows = (ref) => git(["rev-parse", ref + ":.github/workflows"]);
    const branches = git(["for-each-ref", "--format=%(refname)", "refs/heads"]).split("\\n");
    if (!branches.some((ref) => workflows(ref) === workflows(body.sha))) throw new Error("403");
    return git(["update-ref", body.ref, body.sha, ""]);
  }
  if (path === "git/refs/heads/main") {
    if (state.race) git(["update-ref", "refs/heads/main", state.race]);
    delete state.race;
    save();
    if (body.force !== false) throw new Error("Expected no force");
    git(["merge-base", "--is-ancestor", "main", body.sha]);
    return git(["update-ref", "refs/heads/main", body.sha]);
  }
  if (path === "git/ref/heads/main") return { object: { sha: git(["rev-parse", "main"]) } };
  if (path.startsWith("git/matching-refs/"))
    return git(["for-each-ref", "--format=%(refname) %(objecttype) %(objectname)"])
      .split("\\n")
      .map((line) => line.split(" "))
      .filter(([ref]) => ref.startsWith("refs/" + path.slice(18)))
      .map(([ref, type, sha]) => ({ ref, object: { type, sha } }));
  if (path.startsWith("git/commits/")) {
    const [tree, ...parents] = git(["show", "-s", "--format=%T %P", path.slice(12)]).split(" ");
    return { tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) };
  }
  if (path === "actions/runs/7") return { created_at: state.created };
  if (path === "releases?per_page=100") return state.releases;
  if (path.startsWith("compare/")) {
    const [base, head] = path.slice(8).split("...");
    const count = (range) => Number(git(["rev-list", "--count", range]));
    if (count(head + ".." + base)) return "behind";
    return count(base + ".." + head) ? "ahead" : "identical";
  }
  throw new Error("Unexpected call " + path);
};
try {
  const value = answer();
  console.log(args.includes("--jq") ? value : JSON.stringify(value));
} catch {
  process.exit(1);
}
`;

// Every step starts several Git processes.
vi.setConfig({ testTimeout: 60_000 });

let root: string;
let work: string;
let release: Release;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: "pipe" }).trim();
const origin = (...args: string[]) => git("--git-dir", join(root, "origin.git"), ...args);
const state = () => JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
const setState = (change: object) =>
  writeFileSync(join(root, "state.json"), JSON.stringify({ ...state(), ...change }));
const hours = (count: number) => new Date(Date.now() - count * 3_600_000).toISOString();

function commit(files: Record<string, string>, push = true) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git("add", ".");
  git("commit", "-qm", "Change");
  if (push) git("push", "-q", "origin", "HEAD:main");
  return git("rev-parse", "HEAD");
}

const pins = (version: string) => ({
  VERSION: version + "\n",
  "README.md": `npx @terroir-infra/cli@${version} init\n`,
  "infra/bootstrap/release.tf": `locals {\n  terroir_version = "${version}"\n}\n`,
  "apps/cli/package.json": JSON.stringify(
    {
      name: "@terroir-infra/cli",
      version,
      repository: { url: "git+https://github.com/neekolas/terroir.git", directory: "apps/cli" },
      publishConfig: { access: "public" },
      files: ["dist"],
    },
    null,
    2,
  ),
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "terroir-github-"));
  work = join(root, "work");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "files"));
  writeFileSync(join(root, "files/terroir.json"), "{}");
  writeFileSync(join(root, "bin/gh"), stub, { mode: 0o755 });
  writeFileSync(join(root, "state.json"), JSON.stringify({ created: hours(1), releases: [] }));
  vi.stubEnv("PATH", join(root, "bin") + delimiter + process.env.PATH);
  vi.stubEnv("GH_STUB", root);
  for (const role of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv(`GIT_${role}_NAME`, "Test");
    vi.stubEnv(`GIT_${role}_EMAIL`, "test@example.org");
  }
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git("remote", "add", "origin", join(root, "origin.git"));
  const base = commit({
    ...pins("0.0.1"),
    "code.ts": "one",
    ".github/workflows/test.yml": "one",
  });
  // The first job of the workflow does this.
  git("push", "-q", "origin", "HEAD:release-candidate");
  // The expected tree is written by hand, not by the code under test.
  commit(pins("0.0.2"), false);
  release = {
    repository: "o/r",
    commit: base,
    version: "0.0.2",
    previous: "0.0.1",
    tree: git("rev-parse", "HEAD^{tree}"),
    runId: "7",
    canMoveMain: true,
    checkout: work,
  };
  git("reset", "-q", "--hard", base);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const before = { versions: ["0.0.0-stage", "0.0.1"] };
const after = { versions: [...before.versions, "0.0.2"] };

test("a stable release tags the version commit, and a rerun after any stop changes nothing", async () => {
  createTag(release, before);
  const tag = origin("rev-parse", "v0.0.2");
  expect(origin("show", "-s", "--format=%T %P", tag)).toBe(`${release.tree} ${release.commit}`);
  expect(origin("rev-parse", "main")).toBe(release.commit);

  // Reruns can come days later, with none or all of the packages on npm.
  setState({ created: hours(24 * 20) });
  createTag(release, before);
  createTag(release, { versions: [...after.versions, "0.1.0"] });
  await createRelease(release, join(root, "files"));
  await createRelease(release, join(root, "files"));
  await moveMain(release);
  await moveMain(release);

  expect(origin("rev-parse", "v0.0.2", "main")).toBe(`${tag}\n${tag}`);
  expect(state().releases).toHaveLength(1);
  const { args } = state().releases[0];
  expect(args.join(" ")).toContain(`name the commit ${release.commit}`);
  expect(args).toContain("--notes-start-tag=v0.0.1");
  expect(args).not.toContain("--prerelease");
});

test("commits merged after the build stay out of the release but not out of main", async () => {
  const newer = commit({ "code.ts": "two", ".github/workflows/test.yml": "two" });
  createTag(release, before);
  expect(origin("show", "v0.0.2:code.ts")).toBe("one");

  // Another commit arrives just before main moves.
  const race = commit({ "code.ts": "three" }, false);
  git("push", "-q", "origin", "HEAD:refs/heads/race");
  setState({ race });
  await moveMain(release);
  expect(origin("rev-parse", "main~1", "main~2")).toBe(`${race}\n${newer}`);
  expect(origin("show", "main:VERSION")).toBe("0.0.2");
  expect(origin("diff", "--name-only", "main~1", "main").split("\n").sort()).toEqual(
    Object.keys(pins("0.0.2")).sort(),
  );
  expect(origin("show", "v0.0.2:code.ts")).toBe("one");
});

test("main never goes back to a lower version", async () => {
  createTag(release, before);
  const higher = commit(pins("0.1.0"));
  await moveMain(release);
  expect(origin("rev-parse", "main")).toBe(higher);
});

test("a version that main already has is tagged without a version commit", async () => {
  const first = { ...release, version: "0.0.1", previous: "" };
  createTag(first, { versions: ["0.0.0-stage"] });
  await moveMain(first);
  expect(origin("rev-parse", "v0.0.1", "main")).toBe(`${release.commit}\n${release.commit}`);
});

test("a run that is too old, outdated or incomplete stops before it makes a tag", () => {
  expect(() => createTag({ ...release, canMoveMain: false }, before)).toThrow("Set RELEASE_APP");
  expect(() => createTag({ ...release, tree: release.commit }, before)).toThrow("differs");
  setState({ created: hours(25) });
  expect(() => createTag(release, before)).toThrow("older than 24 hours");
  expect(origin("tag")).toBe("");
});

test("a stopped run cannot publish a higher version over a release made since", () => {
  const minor = { ...release, version: "0.1.0" };
  commit(pins("0.1.0"), false);
  minor.tree = git("rev-parse", "HEAD^{tree}");
  expect(() => createTag(minor, after)).toThrow("since this run started");
  expect(origin("tag")).toBe("");
  createTag(minor, before);
  expect(() => createTag(minor, after)).toThrow("since this run started");
  const prerelease = { ...release, version: "0.0.2-prerelease-0123456" };
  expect(() => createTag(prerelease, after)).toThrow("since this run started");
});

test("a tag on other content or another commit stops the release", () => {
  origin("tag", "v0.0.2", release.commit);
  expect(() => createTag(release, before)).toThrow("does not point");
  const other = commit({ ...pins("0.0.2"), "code.ts": "other" });
  origin("tag", "-f", "v0.0.2", other);
  expect(() => createTag(release, before)).toThrow("does not point");
  const moved = git("commit-tree", release.tree, "-p", other, "-m", "Same files");
  git("push", "-qf", "origin", moved + ":refs/tags/v0.0.2");
  expect(() => createTag(release, before)).toThrow("does not point");
});

test("a prerelease tags its main commit and never replaces one from a later commit", async () => {
  const name = (sha: string) => `0.0.2-prerelease-${sha.slice(0, 7)}`;
  const older = { ...release, version: name(release.commit), canMoveMain: false };
  const sha = commit({ "code.ts": "two" });
  const newer = { ...older, commit: sha, version: name(sha) };
  createTag(newer, before);
  expect(origin("rev-parse", "v" + newer.version)).toBe(sha);
  await createRelease(newer, join(root, "files"));
  expect(state().releases[0].args).toContain("--prerelease");

  const npm = (next: string) => ({ versions: [...before.versions, next], next });
  expect(() => createTag(older, npm(newer.version))).toThrow("from a later commit");
  createTag(older, before);
  origin("tag", "-d", "v" + newer.version);
  createTag(newer, npm(older.version));
  expect(origin("rev-parse", "v" + newer.version)).toBe(sha);
});

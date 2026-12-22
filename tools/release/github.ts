// What the publishing job does on GitHub, before and after npm. Every command
// can run again after a stop and continues from what it finds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isNewerRelease, isRelease } from "../../packages/domain/src/release.ts";
import { bump, commitFiles, publishedVersions, stableVersions } from "./version.ts";

export interface Release {
  repository: string;
  // The main commit that was built.
  commit: string;
  version: string;
  // The last stable version when the run started, or empty.
  previous: string;
  // The Git tree of that commit with the version set.
  tree: string;
  runId: string;
  // Whether the credentials for moving main exist.
  canMoveMain: boolean;
  // A checkout of the commit.
  checkout: string;
}

const run = (command: string, args: string[], input?: string, cwd?: string) =>
  execFileSync(command, args, { cwd, input, encoding: "utf8", maxBuffer: 48 * 1024 * 1024 });

function api(release: Release, path: string, body?: object, method = "POST") {
  const url = `repos/${release.repository}/${path}`;
  return JSON.parse(
    body
      ? run("gh", ["api", url, "--method", method, "--input", "-"], JSON.stringify(body))
      : run("gh", ["api", url]),
  );
}

const isStable = ({ version }: Release) => !version.includes("-");

// A prerelease is never committed. Neither is a version that main already has.
function needsCommit(release: Release) {
  const current = commitFiles(release.commit, release.checkout).read("VERSION").trim();
  return isStable(release) && current !== release.version;
}

function commitVersion(release: Release, parent: string) {
  const files = bump(commitFiles(parent, release.checkout), release.version);
  const base = run("git", ["rev-parse", parent + "^{tree}"], undefined, release.checkout).trim();
  const { sha: tree } = api(release, "git/trees", {
    base_tree: base,
    tree: Array.from(files, ([path, content]) => ({
      path,
      mode: "100644",
      type: "blob",
      content,
    })),
  });
  if (parent === release.commit)
    assert.equal(tree, release.tree, "The version commit differs from the files that were built");
  const message = `Set the version to ${release.version}`;
  return api(release, "git/commits", { message, tree, parents: [parent] }).sha as string;
}

// Returns the tagged commit, or nothing without a tag. Any other tag is an error.
function findTag(release: Release): string | undefined {
  const name = `tags/v${release.version}`;
  const refs: { ref: string; object: { type: string; sha: string } }[] = api(
    release,
    `git/matching-refs/${name}`,
  );
  const found = refs.find(({ ref }) => ref === `refs/${name}`)?.object;
  if (!found) return;
  let matches = found.type === "commit" && found.sha === release.commit;
  if (found.type === "commit" && needsCommit(release)) {
    const { tree, parents } = api(release, `git/commits/${found.sha}`);
    matches =
      tree.sha === release.tree && parents.length === 1 && parents[0].sha === release.commit;
  }
  assert(matches, "Release tag does not point to the released commit");
  return found.sha;
}

async function requireTag(release: Release) {
  // A new tag can take a moment to appear.
  for (let attempt = 0; attempt < 5; attempt++) {
    const sha = findTag(release);
    if (sha) return sha;
    await setTimeout(5000);
  }
  assert.fail("Could not read the release tag");
}

export function createTag(release: Release, npm: { versions: string[]; next?: string }) {
  const { commit, version } = release;
  assert(
    !isStable(release) || release.canMoveMain,
    "Set RELEASE_APP_CLIENT_ID and RELEASE_APP_PRIVATE_KEY in the release environment first",
  );
  // The CLI is published last, so with it npm already has every package.
  if (!npm.versions.includes(version)) {
    // A newer release can hold commits that this one lacks.
    const last = stableVersions(npm.versions).at(-1) ?? "";
    assert.equal(last, release.previous, "npm has another stable version since this run started");
    if (!isStable(release) && isRelease(npm.next)) {
      const path = `repos/${release.repository}/compare/${commit}...v${npm.next}`;
      const status = run("gh", ["api", path, "--jq", ".status"]).trim();
      assert(status !== "ahead", `The prerelease ${npm.next} is from a later commit`);
    }
  }
  if (findTag(release)) return;
  const age = Date.now() - Date.parse(api(release, `actions/runs/${release.runId}`).created_at);
  assert(age <= 24 * 60 * 60 * 1000, "This run is older than 24 hours. Start a new one");
  const sha = needsCommit(release) ? commitVersion(release, commit) : commit;
  api(release, "git/refs", { ref: `refs/tags/v${version}`, sha });
}

export async function createRelease(release: Release, directory: string) {
  const { repository, commit, version, previous } = release;
  const tag = "v" + version;
  const sha = await requireTag(release);
  const releases: { tag_name: string; draft: boolean }[] = api(release, "releases?per_page=100");
  if (releases.some((item) => item.tag_name === tag && !item.draft)) {
    console.log("Already released", tag);
    return;
  }
  const flags = isStable(release) ? [] : ["--prerelease"];
  if (isStable(release) && previous) flags.push(`--notes-start-tag=v${previous}`);
  if (sha !== commit)
    flags.push(
      "--notes",
      `npm provenance and \`terroir.json\` name the commit ${commit} on \`main\`. The tag names the commit that sets the version on top of it.`,
    );
  const files = readdirSync(directory).map((file) => join(directory, file));
  run("gh", [
    "release",
    "create",
    tag,
    `--repo=${repository}`,
    "--verify-tag",
    `--title=Terroir ${version}`,
    "--generate-notes",
    ...flags,
    ...files,
  ]);
  await requireTag(release);
}

// Gives main the released version. Commits that arrived after the released one
// stay out of the release, so main then gets its own version commit.
export async function moveMain(release: Release) {
  const { commit, version, checkout } = release;
  const tagged = await requireTag(release);
  for (let attempt = 1; ; attempt++) {
    const tip: string = api(release, "git/ref/heads/main").object.sha;
    run("git", ["fetch", "--quiet", "--depth=1", "--no-tags", "origin", tip], undefined, checkout);
    const current = commitFiles(tip, checkout).read("VERSION").trim();
    if (current === version || isNewerRelease(current, version)) {
      console.log(`main is at version ${current}`);
      return;
    }
    const sha = tip === commit ? tagged : commitVersion(release, tip);
    try {
      api(release, "git/refs/heads/main", { sha, force: false }, "PATCH");
      console.log(`Moved main to version ${version}`);
      return;
    } catch (error) {
      if (attempt === 5) throw error;
    }
  }
}

if (import.meta.main) {
  const [command, directory] = process.argv.slice(2);
  const { env } = process;
  const release: Release = {
    repository: env.GITHUB_REPOSITORY!,
    commit: env.GITHUB_SHA!,
    version: env.VERSION!,
    previous: env.PREVIOUS!,
    tree: env.TREE!,
    runId: env.GITHUB_RUN_ID!,
    canMoveMain: env.CAN_MOVE_MAIN === "true",
    checkout: process.cwd(),
  };
  assert(isRelease(release.version) && (!release.previous || isRelease(release.previous)));
  for (const id of [release.commit, release.tree]) assert.match(id, /^[0-9a-f]{40}$/);
  if (command === "tag") createTag(release, await publishedVersions());
  else if (command === "release" && directory) await createRelease(release, directory);
  else if (command === "main") await moveMain(release);
  else assert.fail("Use github.ts tag, github.ts release DIRECTORY or github.ts main");
}

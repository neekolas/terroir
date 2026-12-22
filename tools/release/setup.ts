// One-time maintainer setup. Never run this from a release job.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateDirectory } from "../bootstrap/private-directory.ts";
import { workspaceDirectories } from "./version.ts";

const registry = "https://registry.npmjs.org/";
const repo = "neekolas/terroir";
const names = workspaceDirectories()
  .map((dir) => {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    assert.match(pkg.name, /^@terroir-infra\/[a-z0-9-]+$/);
    assert(!pkg.private && pkg.publishConfig?.access === "public");
    return pkg.name as string;
  })
  .sort();
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [mode, username, only, ...extra] = args.filter((arg) => arg !== "--dry-run");
if (!mode || mode === "--help") {
  console.log(names.join("\n"));
  console.log(`
Preview only. No registry calls.
pnpm release:setup reserve USER [PACKAGE]   Publish missing names at 0.0.0-bootstrap (public)
pnpm release:setup trust USER [PACKAGE]     Authorize ${repo} release.yml, environment release
Add --dry-run to check without writes. Omit PACKAGE for all ${names.length} packages. See .agents/skills/publish-release before running.`);
  process.exit(0);
}
assert(
  (mode === "reserve" || mode === "trust") &&
    username &&
    !extra.length &&
    (!only || names.includes(only)),
  "Run pnpm release:setup for usage.",
);
// pnpm injects settings into package scripts that npm does not recognize.
// Retain npm's registry, login, 2FA and user configuration.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !/^npm_config_(npm_globalconfig|verify_deps_before_run|overrides|_.*_registry)$/i.test(key),
  ),
);
const npm = (...args: string[]) =>
  execFileSync("npm", [...args, "--registry=" + registry], { env, encoding: "utf8" }).trim();
function stop(message: string): never {
  console.error(message);
  process.exit(1);
}
if (!["undefined", registry].includes(npm("config", "get", "@terroir-infra:registry")))
  stop("Remove the custom scope registry before proceeding.");
if (npm("whoami") !== username) stop("Check the signed-in account with npm whoami.");
if (!Object.hasOwn(JSON.parse(npm("org", "ls", "terroir-infra", username, "--json")), username))
  stop("Expected a member of the terroir-infra npm organization.");

// Public metadata can return 404 for a reserved name, including npm's
// 0.0.0-stage placeholder. Use the authenticated organization inventory.
const packages = (owner: string) => JSON.parse(npm("access", "list", "packages", owner, "--json"));
const org = packages("terroir-infra");
const selected = only ? [only] : names;
if (mode === "trust") {
  const access = packages(username);
  for (const name of selected) {
    if (!Object.hasOwn(org, name))
      stop(
        `Missing ${name} in the npm organization. Check npm access list packages terroir-infra before reserving it.`,
      );
    if (access[name] !== "read-write") stop("Write access required for " + name);
    const visibility = JSON.parse(npm("access", "get", "status", name, "--json"));
    if (visibility[name] !== "public") stop("Check package visibility for " + name);
    // A placeholder may have no repository metadata. Restrict this setup
    // path to initial reservations, never an unrelated version or package.
    const tags = npm("dist-tag", "ls", name);
    if (
      !tags
        .split("\n")
        .every((line) => /^(bootstrap|latest): 0\.0\.0-(bootstrap|stage)$/.test(line))
    )
      stop("Review existing versions and configure the publisher manually for " + name);
  }
}
for (const name of selected) {
  if (mode === "trust") {
    const current = npm("trust", "list", name, "--json");
    if (current && current !== "[]") {
      console.log("Skipping existing publisher. Check with npm trust list " + name);
      continue;
    }
    execFileSync(
      "npm",
      [
        "trust",
        "github",
        name,
        "--repo",
        repo,
        "--file",
        "release.yml",
        "--env",
        "release",
        "--allow-publish",
        ...(dryRun ? ["--dry-run"] : []),
        "--registry=" + registry,
      ],
      { env, stdio: "inherit" },
    );
    continue;
  }
  if (Object.hasOwn(org, name)) {
    console.log("Skipping existing package " + name);
    continue;
  }
  const response = await fetch(registry + name.replace("/", "%2f"), {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  await response.body?.cancel();
  if (response.status !== 404) stop("Check the existing package or registry status for " + name);
  if (dryRun) {
    console.log("Would reserve " + name);
    continue;
  }
  const cwd = privateDirectory("terroir-reserve-");
  try {
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name,
        version: "0.0.0-bootstrap",
        description: "Reserved for Terroir releases",
        repository: { type: "git", url: "git+https://github.com/" + repo + ".git" },
      }),
    );
    execFileSync(
      "npm",
      [
        "publish",
        "--access",
        "public",
        "--tag",
        "bootstrap",
        "--ignore-scripts",
        "--registry=" + registry,
      ],
      { cwd, env, stdio: "inherit" },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

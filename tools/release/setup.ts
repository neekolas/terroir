// One-time maintainer setup. Never run this from a release job.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const [mode, username, only, ...extra] = process.argv.slice(2);
if (!mode || mode === "--help") {
  console.log(names.join("\n"));
  console.log(`
Preview only. No registry calls.
pnpm release:setup reserve USER [PACKAGE]   Publish missing names at 0.0.0-bootstrap (public)
pnpm release:setup trust USER [PACKAGE]     Authorize ${repo} release.yml, environment release
Omit PACKAGE for all ${names.length} packages. See docs/release.md before running.`);
  process.exit(0);
}
assert(
  (mode === "reserve" || mode === "trust") &&
    username &&
    !extra.length &&
    (!only || names.includes(only)),
  "Run pnpm release:setup for usage.",
);
const npm = (...args: string[]) =>
  execFileSync("npm", [...args, "--registry=" + registry], { encoding: "utf8" }).trim();
assert(
  ["undefined", registry].includes(npm("config", "get", "@terroir-infra:registry")),
  "Remove the custom scope registry before proceeding.",
);
assert.equal(npm("whoami"), username, "Check the signed-in npm account.");
assert(
  Object.hasOwn(JSON.parse(npm("org", "ls", "terroir-infra", username, "--json")), username),
  "Expected a member of the terroir-infra npm organization.",
);

for (const name of only ? [only] : names) {
  const response = await fetch(registry + name.replace("/", "%2f"), {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  assert([200, 404].includes(response.status), name + " lookup failed: " + response.status);
  const exists = response.ok;
  if (mode === "trust") {
    assert(exists, "Reserve " + name + " first.");
    type Package = { repository?: { url?: string } };
    const metadata = (await response.json()) as Package & { versions?: Record<string, Package> };
    const source = metadata.repository ?? metadata.versions?.["0.0.0-bootstrap"]?.repository;
    assert(
      source?.url === "git+https://github.com/" + repo + ".git",
      "Verify package ownership and repository for " + name,
    );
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
        "--registry=" + registry,
      ],
      { stdio: "inherit" },
    );
    continue;
  }
  await response.body?.cancel();
  if (exists) {
    console.log("Skipping existing package " + name);
    continue;
  }
  const cwd = mkdtempSync(join(tmpdir(), "terroir-reserve-"));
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
      { cwd, stdio: "inherit" },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

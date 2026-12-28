// Exercise packed releases outside the repository with no real credentials.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { privateDirectory } from "../bootstrap/private-directory.ts";
import { releaseVersion } from "./version.ts";

const version = releaseVersion();
// The remaining arguments are earlier releases to upgrade from.
const [directory, ...older] = process.argv.slice(2);
const output = resolve(directory);
const staging = privateDirectory("terroir-release-");
const env = { PATH: process.env.PATH, HOME: staging };
const versions = new Set([version, ...older]);
const bin = (from: string) => join(staging, from, "node_modules/.bin/terroir");
const dist = (from: string) => join(staging, from, "node_modules/@terroir-infra/cli/dist");
const run = (from: string, ...args: string[]) =>
  execFileSync(bin(from), args, { cwd: staging, env, encoding: "utf8" });
try {
  for (const from of versions) {
    const prefix = join(staging, from);
    const root = join(prefix, "platform");
    const spec =
      from === version
        ? join(output, `terroir-infra-cli-${version}.tgz`)
        : "@terroir-infra/cli@" + from;
    execFileSync(
      "npm",
      ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", spec],
      { cwd: staging, env },
    );
    assert.equal(run(from, "--version").trim(), from);
    const metadata = JSON.parse(readFileSync(join(dist(from), "release.json"), "utf8"));
    if (from !== version && metadata.manifest?.schema === 1) {
      console.log("Legacy private roots require their original CLI", from);
      continue;
    }
    assert.equal(metadata.schema, 2);
    assert.equal(metadata.source, "published");
    run(
      from,
      "init",
      root,
      "--hostname",
      "tf.example.org",
      "--org",
      "acme",
      "--owner",
      "owner@example.org",
      ...(from === version ? [] : ["--recovery", "cloudflare-only"]),
    );
    assert(!existsSync(root + ".private"));
    for (const name of ["terroir.json", "terroir.lock.json", "org.tf", "workspaces.tf"])
      assert(existsSync(join(root, name)), "Missing " + name);
    assert.match(readFileSync(join(root, "backend.tf"), "utf8"), /platform-bootstrap/);
    const status = JSON.parse(run(from, "status", root, "--json"));
    assert.equal(status.desired, from);
    if (from === version) {
      assert.match(run(from, "local", "--help"), /disposable/);
      assert.doesNotMatch(run(from, "init", "--help"), /--starter/);
      assert.match(run(from, "install", "--help"), /--recovery-dir/);
      const config = JSON.parse(readFileSync(join(root, "terroir.json"), "utf8"));
      assert.equal(config.recovery, "cloudflare-only");
      assert.equal(config.vault, undefined);
      const instructions = JSON.parse(run(from, "instructions", "--json"));
      assert.equal(instructions.message, readFileSync(join(root, "AGENTS.md"), "utf8"));
      assert.equal(status.phase, "prepared");
      const preview = spawnSync(bin(from), ["install", root, "--dry-run", "--json"], {
        cwd: staging,
        env,
        encoding: "utf8",
      });
      assert.equal(preview.status, 3);
      assert.match(JSON.parse(preview.stdout).blockers.join(" "), /CLOUDFLARE_API_TOKEN/);
      assert.deepEqual(JSON.parse(run(from, "upgrade", root, "--dry-run", "--json")).changes, []);
    }
    const custom = join(root, "operator.tf");
    writeFileSync(custom, "locals { operator = true }\n");
    if (from !== version) {
      run(version, "upgrade", root, "--dry-run", "--json");
      assert.equal(readFileSync(custom, "utf8"), "locals { operator = true }\n");
      assert.equal(JSON.parse(run(from, "status", root, "--json")).desired, from);
    }
    console.log("Verified CLI init", from);
  }

  // Run destructive negative controls last, against the disposable current CLI.
  const runtime = join(dist(version), "runtime.tgz");
  writeFileSync(runtime, "tampered", { flag: "a" });
  const result = spawnSync(bin(version), ["status", join(staging, version, "platform"), "--json"], {
    cwd: staging,
    env,
    encoding: "utf8",
  });
  const local = spawnSync(bin(version), ["local"], {
    cwd: staging,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(local.status, 3);
  assert.match(local.stderr, /verify the CLI/);
  assert.equal(result.status, 3);
  assert.match(JSON.parse(result.stdout).blockers.join(" "), /verify the CLI/);
} finally {
  rmSync(staging, { recursive: true, force: true });
}

// Runs on a fresh hosted runner, outside the workspace, with no package scripts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const mode = process.argv[2];
assert(mode === "check" || mode === "publish");
const manifest = JSON.parse(readFileSync("terroir.json", "utf8"));
assert.equal(manifest.source, "published");
assert.match(manifest.runnerImage, /^ghcr\.io\/neekolas\/terroir-runner@sha256:[a-f0-9]{64}$/);
for (const value of [manifest.cliSha256, manifest.runtimeSha256, manifest.modulesSha256])
  assert.match(value, /^[a-f0-9]{64}$/);
assert.equal(manifest.commit, process.env.GITHUB_SHA);
assert.equal(manifest.runnerImage, process.env.TERROIR_RUNNER_IMAGE);
assert.equal(manifest.version, process.env.VERSION);
assert.equal(manifest.schema, 2);
const artifacts: { name: string; file: string; sha256: string }[] = manifest.packages;
assert(artifacts.some((item) => item.name === "@terroir-infra/cli"));
assert.equal(artifacts.length, new Set(artifacts.map((item) => item.name)).size);
assert.equal(manifest.manual.file, "terroir-docs-" + manifest.version + ".zip");
assert.equal(
  manifest.manual.sha256,
  createHash("sha256").update(readFileSync(manifest.manual.file)).digest("hex"),
);
assert.deepEqual(
  readdirSync(".").sort(),
  [...artifacts.map((item) => item.file), manifest.manual.file, "terroir.json"].sort(),
);
const todo = [];
const registry = "https://registry.npmjs.org/";
for (const { name, file, sha256 } of artifacts) {
  assert.match(name, /^@terroir-infra\/[a-z0-9-]+$/);
  assert.equal(file, name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz");
  const bytes = readFileSync(file);
  assert.equal(sha256, createHash("sha256").update(bytes).digest("hex"));
  if (name === "@terroir-infra/cli") {
    const member = (path: string) =>
      execFileSync("tar", ["-xOzf", file, "package/dist/" + path], { maxBuffer: 48 * 1024 * 1024 });
    const expected = { ...manifest };
    delete expected.packages;
    delete expected.manual;
    assert.deepEqual(JSON.parse(member("release.json").toString()), expected);
    assert.equal(createHash("sha256").update(member("cli.js")).digest("hex"), manifest.cliSha256);
    assert.equal(
      createHash("sha256").update(member("runtime.tgz")).digest("hex"),
      manifest.runtimeSha256,
    );
  }
  const result = await fetch(registry + name.replace("/", "%2f") + "/" + manifest.version);
  if (result.status === 200) {
    const metadata = (await result.json()) as { dist: { integrity: string } };
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    assert.equal(metadata.dist.integrity, integrity, "Published bytes differ for " + name);
    console.log("Already published", name);
  } else {
    assert.equal(result.status, 404);
    todo.push(file);
  }
}
if (mode === "publish") {
  const cwd = mkdtempSync(join(tmpdir(), "terroir-publish-"));
  for (const file of todo) {
    execFileSync(
      "pnpm",
      [
        "publish",
        resolve(file),
        "--no-git-checks",
        "--ignore-scripts",
        "--access",
        "public",
        // npm would otherwise point `latest` at a prerelease.
        "--tag",
        manifest.version.includes("-") ? "next" : "latest",
        "--registry=" + registry,
      ],
      { cwd, stdio: "inherit" },
    );
  }
}

// Runs on a fresh hosted runner, outside the workspace, with no package scripts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, verify } from "node:crypto";

const mode = process.argv[2];
assert(mode === "check" || mode === "publish");
const { manifest, signature, publicKey } = JSON.parse(readFileSync("terroir.json", "utf8"));
assert.equal(publicKey.trim(), process.env.TERROIR_RELEASE_PUBLIC_KEY?.trim());
assert.equal(publicKey, readFileSync("terroir.pem", "utf8"));
assert(
  verify(null, Buffer.from(JSON.stringify(manifest)), publicKey, Buffer.from(signature, "base64")),
);
assert.equal(manifest.commit, process.env.GITHUB_SHA);
assert.equal(manifest.runnerImage, process.env.TERROIR_RUNNER_IMAGE);
assert.equal(manifest.version, process.env.VERSION);
assert.equal(manifest.schema, 1);
const artifacts: { name: string; file: string; sha256: string }[] = manifest.packages;
assert(artifacts.some((item) => item.name === "@terroir-infra/cli"));
assert.equal(artifacts.length, new Set(artifacts.map((item) => item.name)).size);
assert.deepEqual(
  readdirSync(".")
    .filter((name) => name.endsWith(".tgz"))
    .sort(),
  artifacts.map((item) => item.file).sort(),
);
const todo = [];
const registry = "https://registry.npmjs.org/";
for (const { name, file, sha256 } of artifacts) {
  assert.match(name, /^@terroir-infra\/[a-z0-9-]+$/);
  assert.equal(file, name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz");
  const bytes = readFileSync(file);
  assert.equal(sha256, createHash("sha256").update(bytes).digest("hex"));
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
        "--registry=" + registry,
      ],
      { stdio: "inherit" },
    );
  }
}

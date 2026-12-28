import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseVersion } from "./version.ts";

const [output] = process.argv.slice(2);
const metadata = JSON.parse(readFileSync("apps/cli/dist/release.json", "utf8"));
assert.equal(metadata.schema, 2);
assert.equal(metadata.source, "published");
assert.equal(metadata.version, releaseVersion());
assert.equal(metadata.commit, process.env.GITHUB_SHA);
assert.equal(metadata.runnerImage, process.env.TERROIR_RUNNER_IMAGE);
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
assert.equal(metadata.cliSha256, hash("apps/cli/dist/cli.js"));
assert.equal(metadata.runtimeSha256, hash("apps/cli/dist/runtime.tgz"));
const packages = JSON.parse(readFileSync(join(output, "packages.json"), "utf8"));
const file = "terroir-docs-" + metadata.version + ".zip";
const manual = { file, sha256: hash(join(output, file)) };
writeFileSync(
  join(output, "terroir.json"),
  JSON.stringify({ ...metadata, packages, manual }) + "\n",
  {
    flag: "wx",
  },
);

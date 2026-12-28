// Inspect the actual pnpm archives. No signing or publishing credentials here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseVersion, workspaceDirectories } from "./version.ts";

const output = process.argv[2];
const version = releaseVersion();
const packages = new Map<string, { file: string; sha256: string; needs: string[] }>();
// The CLI comes last. Its version on npm then means that every package is there.
const directories = workspaceDirectories().filter((dir) => dir !== "apps/cli");
for (const dir of [...directories, "apps/cli"]) {
  const { name } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.match(name, /^@terroir-infra\/[a-z0-9-]+$/);
  const file = name.slice(1).replace("/", "-") + "-" + version + ".tgz";
  const path = join(output, file);
  const contents = execFileSync("tar", ["-tzf", path], { encoding: "utf8" }).trim().split("\n");
  assert(
    contents.some((f) => !/^package\/(package.json|readme.*|license.*)$/i.test(f)),
    file + " has no payload",
  );
  for (const entry of contents) {
    assert(
      entry.startsWith("package/") &&
        !/(^|\/)(\.\.|\.env.*|\.dev\.vars.*|\.npmrc|\.terraform|.*\.tfstate.*|.*\.tfvars|node_modules)(\/|$)/.test(
          entry,
        ),
      "Unexpected publish path: " + entry,
    );
  }
  const packed = JSON.parse(
    execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" }),
  );
  assert.equal(packed.license, "MIT");
  // The docs package ships the site's copy. Its font licenses can suppress
  // pnpm's automatic inclusion of the workspace license.
  const license = dir === "apps/docs" ? "package/dist/mit.txt" : "package/LICENSE";
  assert.deepEqual(
    execFileSync("tar", ["-xOzf", path, license]),
    readFileSync("LICENSE"),
    "Incorrect license in " + file,
  );
  assert.equal(packed.name, name);
  assert.equal(packed.version, version);
  assert(!packages.has(name));
  const needs = new Set<string>();
  for (const section of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ]) {
    for (const [dep, pin] of Object.entries(packed[section] ?? {})) {
      assert(!/^(workspace|file|link):/.test(String(pin)), "Local dependency in " + file);
      if (dep.startsWith("@terroir-infra/")) {
        assert.equal(pin, version, "Unpinned dependency in " + file);
        needs.add(dep);
      }
    }
  }
  packages.set(name, {
    file,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    needs: [...needs],
  });
}
assert.equal(readdirSync(output).length, packages.size);
const ordered: { name: string; file: string; sha256: string }[] = [];
while (packages.size) {
  const ready = [...packages].find(([, pkg]) =>
    pkg.needs.every((dep) => ordered.some((item) => item.name === dep)),
  );
  assert(
    ready,
    "Missing package or cycle in published dependency graph: " + [...packages.keys()].join(", "),
  );
  const [name, { file, sha256 }] = ready;
  ordered.push({ name, file, sha256 });
  packages.delete(name);
}
writeFileSync(join(output, "packages.json"), JSON.stringify(ordered), { flag: "wx" });
console.log(
  "Publication order",
  ordered.map((item) => item.name),
);

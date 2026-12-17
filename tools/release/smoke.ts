// Run against the packed release, outside the repository and without real operator credentials.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { refreshTemplate } from "../bootstrap/refresh.ts";
import { releaseVersion } from "./version.ts";

const version = releaseVersion();
const output = resolve(process.argv[2]);
const template = resolve("infra/bootstrap");
const staging = mkdtempSync(join(tmpdir(), "terroir-release-"));
const env = {
  PATH: process.env.PATH,
  HOME: staging,
  TERROIR_RELEASE_KEY_FILE: join(output, "terroir.pem"),
};
const previous = Number(version.slice(4)) - 1;
const versions = new Set([version, "0.0.1", ...(previous ? ["0.0." + previous] : [])]);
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
    const cli = join(prefix, "node_modules/.bin/terroir");
    const run = (...args: string[]) =>
      execFileSync(cli, args, { cwd: prefix, env, encoding: "utf8" });
    assert(run("--version").includes(from));
    run("init", root);
    const status = JSON.parse(run("status", root, "--json"));
    assert.equal(status.desired, from);
    for (const name of ["domain.tf", "org.tf"])
      renameSync(join(root + ".private", name), join(root, name));
    const custom = join(root, "operator.tf");
    writeFileSync(custom, "locals { operator = true }\n");
    const changed = refreshTemplate(root, template, false);
    assert.equal(changed.length > 0, from !== version);
    refreshTemplate(root, template, true);
    assert.deepEqual(refreshTemplate(root, template, false), []);
    assert.equal(readFileSync(custom, "utf8"), "locals { operator = true }\n");
    assert.equal(
      readFileSync(join(root, "release.tf"), "utf8"),
      readFileSync(join(template, "release.tf"), "utf8"),
    );
    const managed = join(root, "main.tf");
    writeFileSync(managed, "# local edit");
    assert.throws(() => refreshTemplate(root, template, true), /conflict/);
    assert.equal(readFileSync(managed, "utf8"), "# local edit");
    if (from === version) {
      const runtime = join(prefix, "node_modules/@terroir-infra/cli/dist/runtime.tgz");
      writeFileSync(runtime, "tampered", { flag: "a" });
      const result = spawnSync(cli, ["status", root, "--json"], {
        cwd: prefix,
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 3);
      assert.match(JSON.parse(result.stdout).blockers.join(" "), /verify the signed CLI/);
    }
    console.log(`Verified CLI init ${from} and template refresh to ${version}`);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}

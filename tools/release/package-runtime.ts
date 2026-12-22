import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { moduleDigest } from "./inputs.ts";
import { privateDirectory, privateParent } from "../bootstrap/private-directory.ts";
import { Halt } from "../bootstrap/probes.ts";
import { extractConfiguration } from "../../packages/runner-port/src/archive.ts";

// The release build replaces this constant. A missing archive in an installed
// package must fail closed rather than treating node_modules as a checkout.
declare const __TERROIR_PACKAGED__: boolean;
export function runtimeArchive(): string | undefined {
  return typeof __TERROIR_PACKAGED__ !== "undefined" && __TERROIR_PACKAGED__
    ? join(import.meta.dirname, "runtime.tgz")
    : undefined;
}

let runtime: string | undefined;
let installed = false;
let modulesSha256: string | undefined;

// Never build or install into the npm cache. The CLI may be running from
// a read-only package shared by several installations at once.
export function runtimeRoot(expectedModules?: string): string {
  const archive = runtimeArchive();
  if (!archive) return resolve(import.meta.dirname, "../..");
  if (runtime) {
    if (expectedModules && expectedModules !== modulesSha256)
      throw new Error("Module digest differs");
    return runtime;
  }
  // Reading templates needs no private parent. Commands that start tools
  // check for one themselves, so init and status also work in a sandbox.
  let parent;
  try {
    parent = privateParent();
  } catch {
    parent = tmpdir();
  }
  const dir = privateDirectory("terroir-release-", parent);
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  const tar = gunzipSync(readFileSync(archive), { maxOutputLength: 48 * 1024 * 1024 });
  const files = [...extractConfiguration(tar)];
  modulesSha256 = moduleDigest(files.map(({ name, content }) => [name, content]));
  if (expectedModules && expectedModules !== modulesSha256)
    throw new Error("Module digest differs");
  for (const { name, content, executable } of files) {
    const destination = join(dir, name);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    writeFileSync(destination, content, { flag: "wx", mode: executable ? 0o700 : 0o600 });
  }
  runtime = dir;
  return dir;
}

// Only deployment needs the Cloudflare and UI build toolchain. Keep offline
// recovery, help and Terraform template generation independent of pnpm.
export function installRuntime(): void {
  if (!runtimeArchive() || installed) return;
  privateParent();
  try {
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: runtimeRoot(),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdio: "ignore",
    });
  } catch {
    throw new Halt(
      "Could not install the deployment tools. Check pnpm 10.33.4, npm registry access and available disk space.",
    );
  }
  installed = true;
}

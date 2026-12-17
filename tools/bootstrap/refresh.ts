import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { header } from "../../actions/shared/src/ustar.ts";
import { Halt } from "./probes.ts";

export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const owned = [
  "release.tf",
  "main.tf",
  "domain.tf",
  "org.tf",
  ".terraform.lock.hcl",
  ".terraformignore",
];
const hcl = /\.tf(?:\.json)?$/;

export function replaceFile(path: string, data: string | Buffer) {
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
  renameSync(temp, path);
}

export function regular(root: string, name: string): Buffer | undefined {
  let path = root;
  for (const part of name.split("/")) {
    if (!part || part === "." || part === ".." || /[\\:\p{Cc}]/u.test(part))
      throw new Halt("Unsafe installation path.");
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Halt("Remove symlinks from the platform configuration.");
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Halt("Invalid bootstrap file.");
  return readFileSync(path);
}

function moduleFiles(root: string, dir = "modules"): string[] {
  const path = join(root, dir);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Halt("Expected an ordinary module directory.");
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".terraform") return [];
    if (entry.isSymbolicLink()) throw new Halt("Remove symlinks from the platform modules.");
    const name = dir + "/" + entry.name;
    if (entry.isDirectory()) return moduleFiles(root, name);
    return hcl.test(name) || entry.name === ".terraform.lock.hcl" ? [name] : [];
  });
}

export function templateHashes(template: string) {
  return Object.fromEntries(
    [...owned, ...moduleFiles(template)].map((name) => {
      const bytes = regular(template, name);
      if (!bytes) throw new Halt("The release is missing " + name);
      return [name, sha256(bytes)];
    }),
  );
}

export interface InstalledRelease {
  version: string;
  publicKey: string | null;
  digest: string;
  files: Record<string, string>;
}

export function installedRelease(root: string): InstalledRelease {
  const bytes = regular(root + ".private", "release.json");
  if (!bytes)
    throw new Halt("Missing installation release receipt. Restore the private directory.");
  return JSON.parse(bytes.toString());
}

// An interrupted refresh can leave a mix of old and new files. Accept either
// known digest on resume. Check the entire diff before replacing the first file.
export function refreshTemplate(root: string, template: string, apply: boolean) {
  const receipt = installedRelease(root);
  const old = receipt.files;
  const current = templateHashes(template);
  const changes: string[] = [];
  for (const name of new Set([...Object.keys(old), ...Object.keys(current)])) {
    if (!owned.includes(name) && !name.startsWith("modules/"))
      throw new Halt("Invalid managed file path.");
    const bytes = regular(root, name);
    const digest = bytes && sha256(bytes);
    if (digest === current[name]) continue;
    if (digest !== old[name])
      throw new Halt("Local edits conflict with the release. Review and restore " + name);
    changes.push(name);
  }
  if (apply && (changes.length || JSON.stringify(old) !== JSON.stringify(current))) {
    for (const name of changes) {
      const destination = join(root, name);
      if (current[name] === undefined) unlinkSync(destination);
      else {
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        replaceFile(destination, readFileSync(join(template, name)));
      }
    }
    replaceFile(root + ".private/release.json", JSON.stringify({ ...receipt, files: current }));
  }
  return changes;
}

// A strict allowlist keeps state, cached plugins, operator keys, unreviewed
// variable files and the independent deployment-token root out of the runner.
export function terraformFiles(root: string) {
  const entries = readdirSync(root).filter((name) => hcl.test(name));
  return [...entries, ".terraform.lock.hcl", ...moduleFiles(root)].sort();
}

export function platformArchive(
  root: string,
  entries = [...terraformFiles(root), "installation.auto.tfvars"],
) {
  if (entries.length > 10_000) throw new Halt("Too many bootstrap files.");
  const chunks: Buffer[] = [];
  let total = 1024;
  for (const name of entries.sort()) {
    const bytes = regular(root, name);
    if (!bytes) throw new Halt("Missing required file " + name);
    const pad = (512 - (bytes.length % 512)) % 512;
    total += 512 + bytes.length + pad;
    if (total > 48 * 1024 * 1024) throw new Halt("Expanded configuration exceeds 48 MiB.");
    chunks.push(header(name, bytes.length, false), bytes, Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  const result = gzipSync(Buffer.concat(chunks));
  if (result.length > 32 * 1024 * 1024) throw new Halt("Compressed configuration exceeds 32 MiB.");
  return result;
}

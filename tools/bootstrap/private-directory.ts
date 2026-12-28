import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Halt } from "./probes.ts";

// Node, npm, pnpm and cf all search parent directories for configuration and
// packages. Every parent must belong to this user or root and be closed to others.
function exclusive(path: string) {
  const uid = process.getuid?.();
  for (let dir = realpathSync(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.mode & 0o022 || (stat.uid !== 0 && stat.uid !== uid))
      return false;
    if (dir === dirname(dir)) return true;
  }
}

/** Find a parent for work directories that no other user can influence. */
export function privateParent(): string {
  // Windows keeps the temporary directory in the user's profile and has no mode bits.
  if (process.platform === "win32") return tmpdir();
  const home = join(homedir(), ".terroir");
  for (const parent of [tmpdir(), home]) {
    try {
      if (parent === home) mkdirSync(home, { recursive: true, mode: 0o700 });
      if (exclusive(parent)) return realpathSync(parent);
    } catch {
      // Try the next location. Filesystem errors stay out of CLI output.
    }
  }
  throw new Halt(
    "Other users can write to the temporary and home directories, or they are not writable. Set TMPDIR to a directory that only you can write, inside directories that only you or root can write. A directory in a shared /tmp does not qualify.",
  );
}

// An interrupted process leaves its directory behind. Don't handle signals to
// prevent that. A handler would let a deployment continue with its next step.
// This directory can also hold long-lived operator backups. A name alone
// cannot tell us whether Terroir created a directory for temporary work.
const marker = ".terroir-scratch";
function removeStale(home: string) {
  const day = 86_400_000;
  for (const name of readdirSync(home)) {
    const path = join(home, name);
    try {
      if (!name.startsWith("terroir-")) continue;
      const stat = lstatSync(path);
      if (
        stat.isDirectory() &&
        Date.now() - stat.mtimeMs > day &&
        lstatSync(join(path, marker), { throwIfNoEntry: false })?.isFile()
      )
        rmSync(path, { recursive: true, force: true });
    } catch {
      // Another command removed it, or it belongs to another user, such as root.
    }
  }
}

/** Create a work directory. The caller removes it. */
export function privateDirectory(prefix: string, parent = privateParent()): string {
  const inHome = basename(parent) === ".terroir";
  if (inHome) removeStale(parent);
  const dir = mkdtempSync(join(parent, prefix));
  if (inHome) writeFileSync(join(dir, marker), "", { flag: "wx", mode: 0o600 });
  return dir;
}

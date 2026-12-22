import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

/** Create a work directory that no other user can influence. The caller removes it. */
export function privateDirectory(prefix: string): string {
  // Windows keeps the temporary directory in the user's profile and has no mode bits.
  if (process.platform === "win32") return mkdtempSync(join(tmpdir(), prefix));
  const home = join(homedir(), ".terroir");
  for (const parent of [tmpdir(), home]) {
    try {
      if (parent === home) mkdirSync(home, { recursive: true, mode: 0o700 });
      if (exclusive(parent)) return mkdtempSync(join(realpathSync(parent), prefix));
    } catch {
      // Try the next location. Filesystem errors stay out of CLI output.
    }
  }
  throw new Halt(
    "Other users can write to the temporary and home directories, or they are not writable. Set TMPDIR to a directory that only you can write, inside directories that only you or root can write.",
  );
}

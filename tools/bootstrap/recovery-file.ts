import { constants, lstatSync, realpathSync } from "node:fs";
import { access, open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { bootstrapWorkspaceId } from "../../packages/domain/src/index.ts";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Halt } from "./probes.ts";

// The operator supplies this path on the machine creating or reading the key.
// Never take a destination from a cloned Terraform project.
export function recoveryDirPath(root: string, input?: string) {
  if (!input || /[\p{Cc}\p{Cf}]/u.test(input))
    throw new Halt("Specify a private folder outside the platform directory with --recovery-dir.");
  try {
    const parent = realpathSync(
      input.startsWith("~/") ? resolve(homedir(), input.slice(2)) : resolve(input),
    );
    const dir = lstatSync(parent);
    const diff = relative(realpathSync(root), parent);
    if (dir.isDirectory() && !(dir.mode & 0o022) && (diff === ".." || diff.startsWith(".." + sep)))
      return parent;
  } catch {
    // Do not include filesystem errors in CLI output.
  }
  throw new Halt(
    "Choose an existing directory outside the platform that other users cannot write.",
  );
}

export function recoveryFile(root: string, installationId: string, directory?: string) {
  const path = join(
    recoveryDirPath(root, directory),
    bootstrapWorkspaceId(installationId) + ".key",
  );
  return {
    path,
    async checkNew() {
      try {
        if (!lstatSync(path, { throwIfNoEntry: false })) {
          await access(dirname(path), constants.W_OK | constants.X_OK);
          return;
        }
      } catch {
        // Never overwrite or truncate an existing entry.
      }
      throw new Halt("Check the recovery folder. The key must be new and the folder writable.");
    },
    async create(seed: string) {
      try {
        await writeFile(path, seed + "\n", { flag: "wx", mode: 0o600, flush: true });
      } catch {
        throw new Halt(
          "Could not create the recovery file. Inspect the original location before resuming.",
        );
      }
    },
    async read() {
      try {
        if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const stat = await file.stat();
          if (
            stat.isFile() &&
            stat.nlink === 1 &&
            stat.uid === process.getuid?.() &&
            [0o400, 0o600].includes(stat.mode & 0o777) &&
            stat.size <= 46
          ) {
            return (await file.readFile("utf8")).trimEnd();
          }
        } finally {
          await file.close();
        }
      } catch {
        // A symlink or unreadable entry is never evidence of an absent key.
      }
      throw new Halt(
        "Use your own regular recovery file with permissions 0600 or 0400 and no links.",
      );
    },
  };
}

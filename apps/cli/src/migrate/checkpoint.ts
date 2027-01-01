import { lstatSync, mkdirSync, unlinkSync, writeFileSync, linkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { regular, replaceFile, sha256 } from "../../../../tools/bootstrap/refresh.ts";
import { MigrationError, type Inventory } from "./model.ts";
import type { Receipt } from "./transfer.ts";

export interface RecordBook {
  scope: string;
  selected: Inventory;
  digest: string;
  written?: boolean;
  submitted?: boolean;
  runUrl?: string;
  targets?: Record<string, string>;
  receipts: Record<string, Receipt>;
}

export interface Journal {
  load: () => RecordBook | undefined;
  save: (data: RecordBook) => void;
  write: (file: string, hcl: string) => void;
  verify: (file: string, digest: string) => void;
  close: () => void;
}

// Lock the source/installation pair, even if two clones point to the same deployment.
export function journal(root: string, scope: string, resume: boolean, home = homedir()): Journal {
  const dir = join(home, ".terroir", "migrations");
  const file = scope + ".json";
  const lease = file + ".lock";
  const owner = String(process.pid);
  for (const path of [join(home, ".terroir"), dir]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path);
    if (
      !stat.isDirectory() ||
      (process.getuid &&
        (stat.uid !== process.getuid() || stat.mode & (path === dir ? 0o077 : 0o022)))
    )
      throw new MigrationError("Use a private migration directory owned by your account.");
  }
  const held = regular(dir, lease);
  if (held) {
    const busy = new MigrationError(
      "Another assistant owns this migration. Close it before using --resume.",
    );
    if (!resume || !/^[1-9]\d*$/.test(held.toString())) throw busy;
    try {
      process.kill(Number(held), 0);
      throw busy;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw busy;
    }
    unlinkSync(join(dir, lease));
  }
  writeFileSync(join(dir, lease), owner, { flag: "wx", mode: 0o600 });
  function close() {
    if (regular(dir, lease)?.toString() === owner) unlinkSync(join(dir, lease));
  }
  try {
    const raw = regular(dir, file);
    if (raw && !resume)
      throw new MigrationError("A migration exists. Use --resume to continue it.");
    if (!raw && resume)
      throw new MigrationError(
        "No saved migration here. Check your source, installation and home directory.",
      );
    const saved: RecordBook | undefined = raw && JSON.parse(raw.toString());
    if (saved && saved.scope !== scope)
      throw new MigrationError("This checkpoint belongs to another migration.");
    return {
      load: () => saved,
      save(data) {
        if (regular(dir, lease)?.toString() !== owner || data.scope !== scope)
          throw new MigrationError("Migration ownership changed. Close this assistant.");
        replaceFile(join(dir, file), JSON.stringify(data) + "\n");
      },
      write(name, hcl) {
        const previous = regular(root, name);
        if (previous?.toString() === hcl) return;
        if (previous)
          throw new MigrationError(
            "The Terraform file already exists with different contents. Restore the reviewed file.",
          );
        // A link publishes all bytes at once and cannot clobber another file.
        const temp = join(root, ".migration-" + randomUUID() + ".tmp");
        writeFileSync(temp, hcl, { flag: "wx", mode: 0o600, flush: true });
        try {
          linkSync(temp, join(root, name));
        } finally {
          unlinkSync(temp);
        }
      },
      verify(name, digest) {
        const current = regular(root, name);
        if (!current || sha256(current) !== digest)
          throw new MigrationError("Restore the reviewed Terraform file before continuing.");
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

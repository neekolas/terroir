import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { constants, mkdir, open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);

// In the image the daemon is root, and Terraform with everything it starts is
// the node user. The daemon holds the relay secret and reports the result, so
// that code must not be able to signal, trace or replace anything it uses.
// The local stack runs both as the developer and has no such boundary.
const local = !!process.env.LOCAL_RUNNER_ORIGIN;
const uid = local ? process.getuid!() : 1000;

// Node must change the user before the first exec. Only then does the kernel
// close the unreadable Terraform binary to tracing by its own providers, which
// could otherwise write the output of terraform show.
export const confinedUser = local ? {} : { uid, gid: uid };

// No-new-privs stops setuid programs in the image.
export function confined(file: string, args: string[]): [string, string[]] {
  if (local) return [file, args];
  return ["/usr/bin/setpriv", ["--no-new-privs", "--inh-caps=-all", "--", file, ...args]];
}

// Terraform can pass through and read known names here, but not list, add or
// replace files.
export async function daemonDirectory(path: string) {
  await mkdir(path, { mode: local ? 0o700 : 0o711 });
}
export const daemonFile = { flag: "wx", mode: local ? 0o600 : 0o644 };

// Only before any confined code has run in this tree.
export async function handOver(path: string) {
  if (!local) await execute("/bin/chown", ["-hR", uid + ":" + uid, path]);
}

// Zombies stay listed until the container ends, but can do nothing.
function confinedProcesses() {
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const status = readFileSync(`/proc/${name}/status`, "utf8");
      const owner = /^Uid:\t(\d+)/m.exec(status)?.[1];
      return owner === String(uid) && !/^State:\t[ZX]/m.test(status) ? [Number(name)] : [];
    } catch {
      return [];
    }
  });
}

// A plugin can leave its process group. End every process of the confined user
// before reading what it wrote. The daemon does this itself, because that user
// could stop a helper that runs with its own identity. Two empty scans in a row
// rule out a process that moved to another ID during the first one.
export async function sweep() {
  if (local) return;
  const deadline = Date.now() + 5_000;
  for (let empty = 0; empty < 2;) {
    const found = confinedProcesses();
    empty = found.length ? 0 : empty + 1;
    for (const pid of found) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (!found.length) continue;
    if (Date.now() > deadline) throw new Error("Terraform left a process that does not end");
    await sleep(5);
  }
}

// Confined code chose this name and every directory above it below its own
// root. Accept only a regular file that this user could have read itself.
export async function openOutput(path: string, limit: number) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== uid || stat.size > limit)
      throw new Error("Unexpected output file");
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readOutput(path: string, limit: number) {
  const output = await openOutput(path, limit);
  if (!output) return null;
  try {
    return await output.file.readFile();
  } finally {
    await output.file.close();
  }
}

import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { constants, mkdir, open } from "node:fs/promises";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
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

// Zombies stay listed until the container ends. One can do nothing once its last
// thread has ended. A process that ends during the scan has no status to read.
function scan() {
  const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  const confined: number[] = [];
  let missed = false;
  for (const pid of pids) {
    let status;
    try {
      status = readFileSync(`/proc/${pid}/status`, "utf8");
    } catch {
      missed = true;
      continue;
    }
    const field = (name: string) => new RegExp(`^${name}:\\t(\\w+)`, "m").exec(status)?.[1];
    const ended = /^[ZX]$/.test(field("State") ?? "") && Number(field("Threads")) <= 1;
    if (field("Uid") === String(uid) && !ended) confined.push(Number(pid));
  }
  return { pids: pids.join(), confined, missed };
}

// A plugin can leave its process group. End every process of the confined user
// before reading what it wrote. The daemon does this itself, because that user
// could stop a helper that runs with its own identity. Only two equal, complete
// scans rule out a process that keeps moving to a new ID.
export async function sweep() {
  if (local) return;
  const deadline = Date.now() + 5_000;
  for (let previous; ;) {
    const { pids, confined, missed } = scan();
    for (const pid of confined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    const quiet = !confined.length && !missed;
    if (quiet && pids === previous) return;
    previous = quiet ? pids : undefined;
    if (Date.now() > deadline) throw new Error("Terraform left a process that does not end");
    // Follow a chain of short processes closely, but let the daemon answer.
    await (confined.length ? sleep(5) : setImmediate());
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

import { execFile } from "node:child_process";
import { constants, mkdir, open } from "node:fs/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);

// In the image the daemon is root, and Terraform with everything it starts is
// the node user. The daemon holds the relay secret and reports the result, so
// that code must not be able to signal, trace or replace anything it uses.
// The local stack runs both as the developer and has no such boundary.
const local = !!process.env.LOCAL_RUNNER_ORIGIN;
const uid = local ? process.getuid!() : 1000;

// The bounding set and no-new-privs also stop setuid programs in the image.
export function confined(file: string, args: string[]): [string, string[]] {
  if (local) return [file, args];
  return [
    "/usr/bin/setpriv",
    [
      "--reuid=" + uid,
      "--regid=" + uid,
      "--clear-groups",
      "--no-new-privs",
      "--inh-caps=-all",
      "--bounding-set=-all",
      "--",
      file,
      ...args,
    ],
  ];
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

// A plugin can leave its process group. End every process of the confined user
// before reading what it wrote. The shell itself is not a target of kill -1.
export async function sweep() {
  if (local) return;
  await execute(...confined("/bin/sh", ["-c", "kill -KILL -1 2>/dev/null || :"]));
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

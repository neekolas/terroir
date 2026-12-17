import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import ignore from "ignore";
import { Diagnostic, env, requireThat } from "./github.ts";

const maxUpload = 32 * 1024 * 1024;
const maxExpanded = 48 * 1024 * 1024;
const excluded =
  /(^|\/)(?:\.git|\.terraform|[^/]*\.tfstate(?:\.[^/]*)?|crash(?:\.[^/]*)?\.log|[^/]*\.tfplan|\.env(?:\.[^/]*)?)(?:\/|$)/i;

function relative(path: string) {
  const name = path.replace(/^\.\//, "").replace(/\/$/, "");
  requireThat(
    name &&
      !/[\p{Cc}\\:]/u.test(name) &&
      !name.split("/").some((p) => !p || p === "." || p === ".."),
    "Expected a relative POSIX path inside the configuration",
  );
  return name;
}

// Only ordinary files. Reject names that would require extensions instead of
// truncating them or depending on the host tar's symlink and metadata defaults.
function header(name: string, size: number, executable: boolean) {
  const entry = Buffer.alloc(512);
  let split = -1;
  if (Buffer.byteLength(name) > 100) {
    split = name.indexOf("/");
    while (split >= 0 && Buffer.byteLength(name.slice(split + 1)) > 100)
      split = name.indexOf("/", split + 1);
    requireThat(
      split > 0 && Buffer.byteLength(name.slice(0, split)) <= 155,
      "File path exceeds USTAR limits",
    );
    entry.write(name.slice(0, split), 345);
  }
  entry.write(name.slice(split + 1), 0);
  entry.write(executable ? "0000755" : "0000644", 100);
  entry.write("0000000", 108);
  entry.write("0000000", 116);
  entry.write(size.toString(8).padStart(11, "0"), 124);
  entry.write("00000000000", 136);
  entry.fill(32, 148, 156);
  entry.write("0", 156);
  entry.write("ustar", 257);
  entry.write("00", 263);
  const sum = entry.reduce((n, b) => n + b, 0);
  entry.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return entry;
}

export function archive(
  sha: string,
  directory: string,
  workingDirectory: string,
  variableFiles: string[],
  deadline: number,
) {
  const cwd = env("GITHUB_WORKSPACE");
  function git(args: string[], maxBuffer = 16 * 1024 * 1024, input?: string) {
    // A synchronous child blocks the event loop, including AbortSignal timers.
    const timeout = Math.min(60_000, deadline - Date.now());
    requireThat(timeout > 0, "Deadline expired before upload");
    try {
      return execFileSync("git", ["--no-replace-objects", ...args], {
        cwd,
        maxBuffer,
        input,
        stdio: ["pipe", "pipe", "pipe"],
        timeout,
      });
    } catch {
      throw new Diagnostic(
        "Could not read the Git checkout before upload. Check the checkout and timeout.",
      );
    }
  }
  requireThat(
    git(["rev-parse", "HEAD"]).toString().trim() === sha,
    "Checkout must match GITHUB_SHA",
  );
  const prefix = directory === "." ? "" : relative(directory) + "/";
  const root =
    !workingDirectory || workingDirectory === "." ? "" : relative(workingDirectory) + "/";
  // A workspace subdirectory needs its sibling modules and the same path on the server.
  requireThat(
    !root || !prefix || root === prefix,
    "Match the configured workspace working directory or upload from repository root",
  );
  const tree = git(["ls-tree", "-rzl", root || !prefix ? sha : sha + ":" + prefix.slice(0, -1)]);
  const files = new TextDecoder("utf-8", { fatal: true })
    .decode(tree)
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [meta, ...names] = row.split("\t");
      const [mode, , hash, size] = meta.split(/\s+/);
      return { name: relative(names.join("\t")), hash, size: Number(size), mode };
    });
  const rules = ignore({ ignorecase: false });
  const patterns = files.find((file) => file.name === ".terraformignore");
  if (patterns) {
    requireThat(
      patterns.size <= 256 * 1024 && patterns.mode.startsWith("100"),
      "Invalid .terraformignore",
    );
    rules.add(git(["cat-file", "blob", patterns.hash]).toString("utf8"));
  }
  const included = files.filter((file) => !excluded.test(file.name) && !rules.ignores(file.name));
  requireThat(
    included.some(
      (f) => f.name.startsWith(root) && /^[^/]+\.tf(?:\.json)?$/.test(f.name.slice(root.length)),
    ),
    "No Terraform configuration at the workspace working directory",
  );
  // Let the pinned Terraform parser handle HCL and JSON. Give explicitly
  // selected files auto-load names in the remote root, in input order.
  variableFiles.forEach((path, i) => {
    const file = included.find((f) => f.name === root + relative(path));
    requireThat(
      file && /\.tfvars(?:\.json)?$/.test(path),
      "Expected a committed, included .tfvars or .tfvars.json file",
    );
    const name =
      root +
      "zz_terroir_" +
      String(i).padStart(5, "0") +
      ".auto.tfvars" +
      (path.endsWith(".json") ? ".json" : "");
    requireThat(!included.some((f) => f.name === name), "Conflicting auto.tfvars path");
    included.push({ ...file, name });
  });
  included.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let bytes = 1024;
  for (const file of included) {
    requireThat(
      file.mode === "100644" || file.mode === "100755",
      "Exclude symlinks and submodules using .terraformignore",
    );
    bytes += 512 + Math.ceil(file.size / 512) * 512;
  }
  requireThat(
    included.length <= 10_000 && bytes <= maxExpanded,
    "Configuration exceeds expanded size or file limit",
  );
  const blobs = git(
    ["cat-file", "--batch"],
    maxExpanded + 1024 * 1024,
    included.map((f) => f.hash + "\n").join(""),
  );
  let cursor = 0;
  const chunks: Buffer[] = [];
  for (const file of included) {
    const line = file.hash + " blob " + file.size + "\n";
    requireThat(
      blobs.toString("ascii", cursor, cursor + line.length) === line,
      "Git object mismatch",
    );
    cursor += line.length;
    chunks.push(
      header(file.name, file.size, file.mode === "100755"),
      blobs.subarray(cursor, cursor + file.size),
      Buffer.alloc((512 - (file.size % 512)) % 512),
    );
    cursor += file.size + 1;
  }
  chunks.push(Buffer.alloc(1024));
  const compressed = gzipSync(Buffer.concat(chunks), { level: 6 });
  requireThat(compressed.length <= maxUpload, "Compressed configuration exceeds 32 MiB");
  return compressed;
}

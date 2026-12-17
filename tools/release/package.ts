import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { extractConfiguration } from "../../packages/runner-port/src/archive.ts";

const root = resolve(import.meta.dirname, "../..");
const cli = resolve(root, "apps/cli");
const dist = resolve(cli, "dist");
const input = resolve(cli, "src/cli.ts");
const version = readFileSync(resolve(root, "VERSION"), "utf8").trim();
if (JSON.parse(readFileSync(resolve(cli, "package.json"), "utf8")).version !== version)
  throw new Error("CLI version must match VERSION before packaging.");

// Use a positive list of tracked deployment inputs. Never copy a working
// directory, operator state, build output or a developer's environment.
const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((file) =>
    [
      /^(?:VERSION|package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml|tsconfig\.json|\.dockerignore)$/,
      /^tools\/release\/runtime-version\.ts$/,
      /^infra\/bootstrap\/(?:[\w-]+\/)*(?:[\w-]+\.tf|\.terraform\.lock\.hcl|\.gitignore|\.terraformignore|installation\.auto\.tfvars\.example)$/,
      /^apps\/control-plane\/migrations\/[\w-]+\.sql$/,
      /^apps\/(?:control-plane|oidc-gateway|web)\/(?:package\.json|tsconfig\.json|index\.html|vite\.config\.ts|cloudflare\.config\.ts|build\.ts)$/,
      /^packages\/[\w-]+\/package\.json$/,
      /^(?:apps\/(?:control-plane|oidc-gateway|web)|packages\/[\w-]+|containers\/tf-runner)\/src\/(?:[\w-]+\/)*[\w-]+\.(?:tsx?|css)$/,
      /^containers\/tf-runner\/(?:Dockerfile(?:\.dockerignore)?|Release\.Dockerfile|install\.sh)$/,
    ].some((pattern) => pattern.test(file)),
  );
// Read the index, using a tree instead of a commit to omit the Git PAX
// comment. Fix timestamps and permissions for reproducible release bytes.
const tree = execFileSync("git", ["write-tree"], { cwd: root, encoding: "utf8" }).trim();
const archive = execFileSync(
  "git",
  [
    "-c",
    "tar.umask=0022",
    "archive",
    "--format=tar",
    "--mtime=2000-01-01T00:00:00Z",
    tree,
    "--",
    ...paths,
  ],
  { cwd: root, maxBuffer: 48 * 1024 * 1024 },
);
const entries = new Map(
  [...extractConfiguration(archive)].map(({ name, content }) => [name, content]),
);
for (const name of [
  ...paths,
  "tools/release/runtime-version.ts",
  "containers/tf-runner/Release.Dockerfile",
  "infra/bootstrap/.gitignore",
  "infra/bootstrap/.terraform.lock.hcl",
]) {
  if (!entries.has(name)) throw new Error("Missing deployment input from the Git index: " + name);
}
if (new TextDecoder().decode(entries.get("VERSION")).trim() !== version)
  throw new Error("Stage the new VERSION and runtime inputs before packaging.");

await build({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  define: { __TERROIR_PACKAGED__: "true" },
  plugins: [
    {
      name: "single-cli-entry",
      enforce: "pre",
      transform(code, id) {
        if (id !== input && code.includes("import.meta.main"))
          return code.replaceAll("import.meta.main", "false");
      },
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: input,
    target: "node24",
    outDir: dist,
    emptyOutDir: true,
    license: { fileName: "THIRD-PARTY-NOTICES.md" },
    rolldownOptions: {
      output: { format: "es", codeSplitting: false, entryFileNames: "cli.js" },
    },
  },
});
chmodSync(resolve(dist, "cli.js"), 0o755);
writeFileSync(resolve(dist, "runtime.tgz"), gzipSync(archive, { level: 9 }));

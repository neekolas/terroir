import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { header } from "../../actions/shared/src/ustar.ts";
import { moduleDigest, runtimeInput } from "./inputs.ts";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { extractConfiguration } from "../../packages/runner-port/src/archive.ts";

const published = process.argv[2] === "--published";
const runnerImage = published ? process.env.TERROIR_RUNNER_IMAGE : undefined;
if (
  published &&
  !/^ghcr\.io\/neekolas\/terroir-runner@sha256:[a-f0-9]{64}$/.test(runnerImage ?? "")
)
  throw new Error("Provide the verified digest of the published runner.");
const root = resolve(import.meta.dirname, "../..");
const cli = resolve(root, "apps/cli");
const dist = resolve(cli, "dist");
const input = resolve(cli, "src/cli.ts");
const version = readFileSync(resolve(root, "VERSION"), "utf8").trim();
if (JSON.parse(readFileSync(resolve(cli, "package.json"), "utf8")).version !== version)
  throw new Error("CLI version must match VERSION before packaging.");

// Use a positive list of tracked deployment inputs. Never copy a working
// directory, operator state or a developer's environment.
const paths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(runtimeInput);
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
const inputs = [...extractConfiguration(archive)];
const entries = new Map(inputs.map(({ name, content }) => [name, content]));
for (const name of [
  ...paths,
  "tools/release/runtime-version.ts",
  "containers/tf-runner/Release.Dockerfile",
  "infra/bootstrap/.gitignore",
  "tools/lane.ts",
  "tools/local.ts",
  "apps/docs/public/beret.svg",
  "apps/docs/public/mark.svg",
  "infra/bootstrap/.terraform.lock.hcl",
]) {
  if (!entries.has(name)) throw new Error("Missing deployment input from the Git index: " + name);
}
if (new TextDecoder().decode(entries.get("VERSION")).trim() !== version)
  throw new Error("Stage the new VERSION and runtime inputs before packaging.");

// The release workflow builds the Workers and web app first. Only include
// these named outputs, never a whole build directory or local cf state.
if (published) {
  const assets = "apps/web/dist/client/assets";
  for (const name of [
    "apps/control-plane/dist/index.js",
    "apps/oidc-gateway/dist/index.js",
    "apps/web/dist/client/index.html",
    "apps/web/dist/client/THIRD-PARTY-NOTICES.md",
    ...readdirSync(resolve(root, assets))
      .sort()
      .map((file) => {
        if (!/^[a-zA-Z0-9_-]+\.(js|css|svg|woff2)$/.test(file))
          throw new Error("Unexpected web asset");
        return assets + "/" + file;
      }),
  ]) {
    const file = resolve(root, name);
    if (!lstatSync(file).isFile()) throw new Error("Missing release bundle " + name);
    inputs.push({ name, content: readFileSync(file), executable: false });
  }
}
const chunks = inputs.flatMap(({ name, content, executable }) => [
  header(name, content.length, executable),
  content,
  Buffer.alloc((512 - (content.length % 512)) % 512),
]);
const payload = Buffer.concat([...chunks, Buffer.alloc(1024)]);
if (payload.length > 48 * 1024 * 1024) throw new Error("Deployment bundle exceeds the CLI limit");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (published && commit !== process.env.GITHUB_SHA) throw new Error("Expected the release commit");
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
const runtime = gzipSync(payload, { level: 9 });
writeFileSync(resolve(dist, "runtime.tgz"), runtime);
const metadata = {
  schema: 2,
  source: published ? "published" : "checkout",
  version,
  commit,
  cliSha256: createHash("sha256")
    .update(readFileSync(resolve(dist, "cli.js")))
    .digest("hex"),
  runtimeSha256: createHash("sha256").update(runtime).digest("hex"),
  modulesSha256: moduleDigest(entries),
  runnerImage,
};
writeFileSync(resolve(dist, "release.json"), JSON.stringify(metadata) + "\n");

// Called by build:release in each library. Follow the entry point so local
// tests, fixtures and unrelated workspace files stay outside the tarball.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const library = relative(root, process.cwd());
if (library !== "actions/shared" && !/^packages\/[a-z-]+$/.test(library))
  throw new Error("Run build:release inside a Terroir library.");

rmSync("dist", { recursive: true, force: true });
execFileSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "--types",
    "node",
    "--strict",
    "--verbatimModuleSyntax",
    "--isolatedModules",
    "--skipLibCheck",
    "--declaration",
    "--rewriteRelativeImportExtensions",
    "--noEmitOnError",
    "--rootDir",
    "src",
    "--outDir",
    "dist",
    "src/index.ts",
  ],
  { stdio: "inherit" },
);

// TypeScript 5.9 rewrites runtime specifiers but leaves declaration
// re-exports pointing at .ts files that aren't part of the package.
for (const file of readdirSync("dist", { recursive: true, encoding: "utf8" })) {
  if (!file.endsWith(".d.ts")) continue;
  const path = resolve("dist", file);
  const declarations = readFileSync(path, "utf8");
  const rewritten = declarations.replace(/(from "\.{1,2}\/[^"]+)\.ts"/g, '$1.js"');
  if (rewritten !== declarations) writeFileSync(path, rewritten);
}

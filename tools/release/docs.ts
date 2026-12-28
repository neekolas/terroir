// Verify the same static files that ship in the package, ZIP and Pages artifact.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { releaseVersion } from "./version.ts";

const root = resolve(import.meta.dirname, "../../apps/docs/dist");
const read = (name: string) => readFileSync(resolve(root, name), "utf8");
const index = read("llms.txt");
const version = releaseVersion();
const site = process.env.TERROIR_DOCS_SITE?.replace(/\/$/, "") || "";
const base = site ? new URL(site).pathname.replace(/\/$/, "") : "";
assert(index.startsWith("# Terroir " + version + "\n"));
// Check the old landing page separately so llms.txt only lists guides.
assert(read("docs/index.html").includes(`content="0;url=${base}/start/install/"`));
const pages = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
  (name) => name.endsWith("index.html") && name !== "docs/index.html",
);
assert(pages.includes("start/install/index.html"));
assert(pages.includes("start/login/index.html"));
assert(index.includes("check-login --account ID --json"));
for (const name of pages) {
  const html = read(name);
  assert(!/@@[A-Z_]+@@/.test(html), "Unresolved documentation value in " + name);
  if (name === "index.html") continue;
  const url = site + "/" + name.slice(0, -"index.html".length);
  assert(index.includes("](" + url + ")"), "Missing from llms.txt: " + url);
  for (const match of html.matchAll(
    /@terroir-infra\/cli@(\d+\.\d+\.\d+(?:-prerelease-[a-f0-9]{7,40})?)/g,
  ))
    assert.equal(match[1], version, "Stale CLI example in " + name);
}
assert(read("start/install/index.html").includes("@terroir-infra/cli@" + version));
console.log("Checked " + pages.length + " manual pages for " + version);

// Verify the same static files that ship in the package, ZIP and Pages artifact.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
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

// Both the standalone homepage and Starlight guides must work without JavaScript.
function checkPreview(html: string, url: string) {
  const tags = new Map<string, string>();
  const head = html.slice(0, html.indexOf("</head>"));
  for (const [, key, value] of head.matchAll(
    /<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)"/g,
  )) {
    assert(!tags.has(key), `Duplicate ${key} on ${url}`);
    tags.set(key, value);
  }
  if (site) assert.equal(tags.get("og:url"), url);
  for (const field of ["title", "description", "image", "image:alt"]) {
    assert(tags.get("og:" + field), `Missing og:${field} on ${url}`);
    assert.equal(tags.get("twitter:" + field), tags.get("og:" + field));
  }
  assert.equal(tags.get("twitter:card"), "summary_large_image");
  for (const field of ["og:image", "og:video"]) {
    const src = tags.get(field);
    assert(src && src.startsWith(site + "/"), `Invalid ${field} on ${url}`);
    const file = statSync(resolve(root, src.slice(site.length + 1)));
    assert(file.isFile() && file.size > 0, `Missing media for ${url}`);
  }
}

for (const name of pages) {
  const html = read(name);
  assert(!/@@[A-Z_]+@@/.test(html), "Unresolved documentation value in " + name);
  const url = site + "/" + name.slice(0, -"index.html".length);
  checkPreview(html, url);
  if (name === "index.html") continue;
  assert(index.includes("](" + url + ")"), "Missing from llms.txt: " + url);
  for (const match of html.matchAll(
    /@terroir-infra\/cli@(\d+\.\d+\.\d+(?:-prerelease-[a-f0-9]{7,40})?)/g,
  ))
    assert.equal(match[1], version, "Stale CLI example in " + name);
}
assert(read("start/install/index.html").includes("@terroir-infra/cli@" + version));
console.log("Checked " + pages.length + " manual pages for " + version);

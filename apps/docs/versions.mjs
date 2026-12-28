import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isRelease } from "../../packages/domain/src/release.ts";

const read = (name) => readFileSync(new URL("../../" + name, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const pins = read("infra/bootstrap/main.tf");

// Terroir and its bundled modules share VERSION. External tools follow their
// own constraints. Historical measurements keep the versions that ran.
export const versions = {
  RELEASE: read("VERSION").trim(),
  NODE: pkg.engines.node.replace(/^>=/, ""),
  PNPM: pkg.packageManager.split("@")[1].split("+")[0],
  TERRAFORM: pins.match(/required_version\s*= "= ([\d.]+)"/)[1],
  TFE: pins.match(/hashicorp\/tfe", version = "= ([\d.]+)"/)[1],
  RESTAPI: pins.match(/Mastercard\/restapi", version = "= ([\d.]+)"/)[1],
  CLOUDFLARE: pins.match(/cloudflare\/cloudflare", version = "= ([\d.]+)"/)[1],
};
for (const [name, value] of Object.entries(versions)) {
  if (name === "RELEASE" ? !isRelease(value) : !/^\d+\.\d+\.\d+$/.test(value))
    throw Error("Invalid documentation version " + value);
}

export function docsSubstitutions({ base, site }) {
  const commit =
    process.env.TERROIR_ACTION_SHA ||
    process.env.GITHUB_SHA ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Invalid Terroir action revision");
  function visit(node) {
    for (const field of ["value", "url"]) {
      if (typeof node[field] !== "string") continue;
      node[field] = node[field].replace(/@@([A-Z_]+)@@/g, (_, key) => {
        if (key === "CLI") return "@terroir-infra/cli@" + versions.RELEASE;
        if (key === "ACTION") return commit;
        if (key === "MANUAL") return site || "the Terroir documentation at /llms.txt";
        if (!Object.hasOwn(versions, key)) throw Error("Unknown documentation pin " + key);
        return versions[key];
      });
    }
    if (node.url?.startsWith("/") && !node.url.startsWith("//")) node.url = base + node.url;
    node.children?.forEach(visit);
  }
  return visit;
}

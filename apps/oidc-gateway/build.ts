import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseManifest } from "./src/manifest.ts";

export function deployment(path?: string) {
  const manifest = parseManifest(
    path ? JSON.parse(readFileSync(path, "utf8")) : { version: 1, grants: [] },
  );
  const digest = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return { manifest, digest };
}

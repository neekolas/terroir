import { readFileSync } from "node:fs";
import { isRelease } from "../../packages/domain/src/release.ts";

// Both Worker configurations run in the app directory at build time.
export const version = readFileSync("../../VERSION", "utf8").trim();
if (!isRelease(version)) throw new Error("Invalid Terroir release");

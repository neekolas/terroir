import { readFileSync } from "node:fs";

// Both Worker configurations run in the app directory at build time.
export const version = readFileSync("../../VERSION", "utf8").trim();
if (!/^0\.0\.[1-9]\d*$/.test(version)) throw new Error("Invalid Terroir release");

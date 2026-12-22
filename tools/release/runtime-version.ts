import { readFileSync } from "node:fs";

// Both Worker configurations run in the app directory at build time. The dev
// server refuses to serve files that a configuration imports, so don't import
// a module here that the Workers use.
export const version = readFileSync("../../VERSION", "utf8").trim();
if (!/^0\.0\.[1-9]\d*(-prerelease-[0-9a-f]{7,40})?$/.test(version))
  throw new Error("Invalid Terroir release");

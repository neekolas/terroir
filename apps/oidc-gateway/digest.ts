import { deployment } from "./build.ts";
if (!process.argv[2]) throw new Error("Expected path to gateway manifest");
console.log(deployment(process.argv[2]).digest);

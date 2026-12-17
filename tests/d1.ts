import { readdirSync, readFileSync } from "node:fs";

// Exercise all directory constraints and triggers in the same order as the installer.
const migrations = new URL("../apps/control-plane/migrations/", import.meta.url);
export const directorySchema = readdirSync(migrations)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(new URL(name, migrations), "utf8"))
  .join("\n");

import { configDefaults, defineConfig } from "vitest/config";

// Installed skills ship their own node:test suites.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ".agents/**", ".claude/**"] },
});

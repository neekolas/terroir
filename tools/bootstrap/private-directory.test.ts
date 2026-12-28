import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { privateDirectory } from "./private-directory.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

// Operator on a shared computer. Tools started in the work directory load
// configuration from its parents, so no parent may be open to other users.
test.skipIf(process.platform === "win32")(
  "work directories avoid every location that other users can write",
  () => {
    const root = realpathSync(privateDirectory("terroir-test-"));
    try {
      const shared = join(root, "shared");
      const nested = join(shared, "mine");
      const home = join(root, "home");
      for (const dir of [shared, nested, home]) mkdirSync(dir, { mode: 0o700 });
      vi.stubEnv("HOME", home);
      vi.stubEnv("TMPDIR", nested);
      expect(dirname(privateDirectory("a-"))).toBe(nested);
      for (const mode of [0o1777, 0o770]) {
        chmodSync(shared, mode);
        vi.stubEnv("TMPDIR", shared);
        expect(dirname(privateDirectory("b-"))).toBe(join(home, ".terroir"));
        vi.stubEnv("TMPDIR", nested);
        expect(dirname(privateDirectory("c-"))).toBe(join(home, ".terroir"));
      }
      // Interrupted commands leave directories behind. Never touch a recent one.
      const [stale, recent] = [privateDirectory("terroir-"), privateDirectory("terroir-")];
      const past = new Date(Date.now() - 2 * 86_400_000);
      const backup = join(home, ".terroir", "terroir-prod");
      mkdirSync(backup);
      utimesSync(backup, past, past);
      utimesSync(stale, past, past);
      privateDirectory("terroir-");
      expect(existsSync(backup)).toBe(true);
      expect([existsSync(stale), existsSync(recent)]).toEqual([false, true]);
      vi.stubEnv("HOME", nested);
      expect(() => privateDirectory("d-")).toThrow("Set TMPDIR");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

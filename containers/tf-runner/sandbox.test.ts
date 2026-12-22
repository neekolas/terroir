import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// Owner: runner. Plan code chooses what lies at an output path. A link or a
// pipe there must neither publish another file nor block the phase.
it("reads only bounded regular files from Terraform's directory", async () => {
  vi.stubEnv("LOCAL_RUNNER_ORIGIN", "http://127.0.0.1:1");
  const root = await mkdtemp(join(tmpdir(), "terroir-output-"));
  try {
    const { readOutput } = await import("./src/sandbox.ts");
    const at = (name: string) => join(root, name);
    await writeFile(at("file"), "saved");
    await symlink(at("file"), at("link"));
    execFileSync("mkfifo", [at("pipe")]);
    expect((await readOutput(at("file"), 5))?.toString()).toBe("saved");
    expect(await readOutput(at("missing"), 5)).toBeNull();
    await expect(readOutput(at("file"), 4)).rejects.toThrow();
    await expect(readOutput(at("link"), 5)).rejects.toThrow();
    await expect(readOutput(at("pipe"), 5)).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  statSync,
  symlinkSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import { assistant, type Setup } from "./assistant.ts";
import { journal } from "./checkpoint.ts";
import { rehearsal, migrate } from "./command.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "terroir-checkpoint-"));
  const setup: Setup = { ...rehearsal(), demo: false };
  const start = (resume = false) => {
    setup.journal = journal(home, setup.scope, resume, home);
    return assistant(setup);
  };
  return {
    home,
    setup,
    start,
    [Symbol.dispose]() {
      setup.journal?.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const one = {
  projects: ["prj-Applications001"],
  teams: ["team-Platform"],
  workspaces: ["ws-api-dev"],
};

test("reject unknown selections, orphaned workspaces, blocked pins and unreviewed writes", async () => {
  using f = fixture();
  const run = f.start();
  await run("scan", {});
  for (const workspaces of [
    ["ws-no"],
    ["ws-legacy-billing"],
    ["ws-networking"],
    ["ws-api-dev", "ws-api-dev"],
  ])
    await expect(run("preview", { ...one, workspaces })).rejects.toThrow();
  const { digest, review } = await run("preview", one);
  await expect(run("write", { digest, review: "old" })).rejects.toThrow("changed");
  expect(readdirSync(f.home)).toEqual([".terroir"]);
  const { file, hcl } = await run("write", { digest, review });
  expect(readFileSync(join(f.home, file), "utf8")).toBe(hcl);
  await run("write", { digest, review });
  await expect(run("preview", one)).rejects.toThrow();
  await expect(run("transfer", { digest, review, stopped: true })).rejects.toThrow("applied");
  writeFileSync(join(f.home, file), "# edited");
  await expect(run("submit", { digest, review })).rejects.toThrow("Restore");
  await expect(run("write", { digest, review })).rejects.toThrow("different");
  expect(readFileSync(join(f.home, file), "utf8")).toBe("# edited");
});

test("restart after an ambiguous queue response and an interrupted raw state upload", async () => {
  using f = fixture();
  const first = f.start();
  expect(() => journal(f.home, f.setup.scope, true, f.home)).toThrow("Another assistant");
  await first("scan", {});
  const { review, digest } = await first("preview", one);
  const proof = { review, digest };
  await first("write", proof);
  let runs = 0;
  f.setup.submit = async (save) => {
    save();
    runs++;
    throw new Error("secret");
  };
  await expect(first("submit", proof)).rejects.not.toThrow("secret");
  f.setup.journal!.close();
  expect(() => journal(f.home, f.setup.scope, false, f.home)).toThrow("--resume");
  const second = f.start(true);
  expect((await second("status", {})).submitted).toBe(true);
  await expect(second("submit", proof)).rejects.toThrow();
  expect(runs).toBe(1);
  await second("check", proof);
  await expect(second("transfer", proof)).rejects.toThrow("writers");
  const { api } = await f.setup.connect();
  const upload = api.upload;
  api.endpoint.token = "tfc_u_one.never-in-checkpoint";
  let uploads = 0;
  api.upload = async (url, raw) => {
    await upload(url, raw);
    uploads++;
    throw new Error("private response");
  };
  const acknowledged = { ...proof, stopped: true };
  await expect(second("transfer", acknowledged)).rejects.toThrow("interrupted");
  f.setup.journal!.close();
  const path = join(f.home, ".terroir", "migrations", f.setup.scope + ".json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const checkpoint = readFileSync(path, "utf8");
  expect(checkpoint).toContain("uploading");
  expect(checkpoint).not.toMatch(
    /private response|lock-reason|tfc_u_|never-in-checkpoint|terraform_data|\/signed\//,
  );
  const resumed = f.start(true);
  api.endpoint.token = "tfc_u_two.different";
  await expect(resumed("transfer", acknowledged)).rejects.toThrow("original Terroir owner token");
  api.endpoint.token = "tfc_u_one.never-in-checkpoint";
  const completed = await resumed("transfer", acknowledged);
  expect(completed.finished).toBe(true);
  expect((await resumed("transfer", acknowledged)).receipts).toEqual(completed.receipts);
  expect(uploads).toBe(1);
  expect(JSON.stringify(completed)).not.toMatch(
    /never-in-checkpoint|lockId|ownerId|tfc_u_|terraform_data/,
  );
});

test("pause during output lookup stops the batch, refresh requires a new review", async () => {
  using f = fixture();
  const run = f.start();
  const scan = f.setup.scan;
  const stale = await scan();
  stale.workspaces.find((w) => w.id === "ws-api-dev")!.stateId = "sv-previous";
  f.setup.scan = async () => stale;
  await run("scan", {});
  const { review, digest } = await run("preview", one);
  const proof = { review, digest, stopped: true };
  await run("write", proof);
  await run("check", proof);
  const pending = run("transfer", proof);
  await run("pause", {});
  expect(await pending).toMatchObject({ paused: true, receipts: [] });
  await expect(run("transfer", proof)).rejects.toThrow("Source state changed");
  f.setup.scan = scan;
  const latest = await run("refresh", proof);
  expect(latest.review).not.toBe(review);
  await expect(run("transfer", proof)).rejects.toThrow("changed");
  expect((await run("transfer", { ...proof, review: latest.review })).finished).toBe(true);
});

test("a symlink cannot replace a generated file or redirect a checkpoint", async () => {
  using f = fixture();
  const run = f.start();
  await run("scan", {});
  const { file, review, digest } = await run("preview", one);
  const outside = join(f.home, "other");
  writeFileSync(outside, "keep");
  symlinkSync(outside, join(f.home, file));
  await expect(run("write", { review, digest })).rejects.toThrow();
  expect(readFileSync(outside, "utf8")).toBe("keep");
});

test("CLI inventory is read-only, marks blockers and rejects accidental secrets in flags", async () => {
  const result = await migrate(["--demo", "--dry-run"], true, Error);
  expect(result).toMatchObject({
    phase: "inventory",
    blockers: [expect.stringContaining("legacy-billing")],
  });
  expect(JSON.stringify(result)).not.toMatch(/terraform_data|credential|\/signed\//);
  await expect(migrate(["--demo", "--token", "private-value"], true, Error)).rejects.not.toThrow(
    "private-value",
  );
  await expect(migrate(["--demo", "--resume"], false, Error)).rejects.toThrow();
  const generated = await migrate(["--demo", "--generate"], true, Error);
  expect(generated.message).toContain('resource "tfe_workspace"');
  expect(generated.message).not.toMatch(/legacy-billing|terraform_data/);
  for (const args of [
    ["--transfer"],
    ["--writers-stopped"],
    ["--resume", "--transfer"],
    ["--generate", "--resume"],
  ])
    await expect(migrate(args, true, Error)).rejects.toThrow("Choose");
});

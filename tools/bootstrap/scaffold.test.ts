import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { extractConfiguration } from "../../packages/runner-port/src/archive.ts";
import {
  archive,
  initialize,
  lockedRelease,
  readInstallation,
  refresh,
  verifyInstallation,
  writeInstallation,
} from "./scaffold.ts";

const flags = {
  hostname: "tf.example.org",
  org: "acme",
  owner: "sam@example.org",
  recovery: "infisical",
  "vault-project": "test-project",
};
const release = {
  version: "0.0.1",
  source: "checkout" as const,
  publicKey: null,
  runnerImage: undefined,
  digest: "0".repeat(64),
};

// The installer's file selection controls what reaches the remote executor.
// The legacy archive deliberately carries local .auto.tfvars, so a regression
// to its default list would expose unrelated installer data.
test("a fresh clone sends only deterministic Terraform inputs to the first run", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-scaffold-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "platform");
  await initialize(root, release, flags, true);
  verifyInstallation(root, release);
  expect(existsSync(root + ".private")).toBe(false);
  const before = archive(root);
  const files = [...extractConfiguration(gunzipSync(before))];
  const body = (name: string) =>
    new TextDecoder().decode(files.find((file) => file.name === name)?.content);
  expect(body("backend.tf")).toContain('name = "platform-bootstrap"');
  expect(body("org.tf")).toContain('data "tfe_workspace" "bootstrap"');
  expect(body("workspaces.tf")).toContain('module "api_dev"');
  for (const { name, content } of files) {
    expect(name).toMatch(/(?:\.tf|\.terraform\.lock\.hcl)$/);
    expect(new TextDecoder().decode(content)).not.toMatch(
      /test-project|CLOUDFLARE_API_TOKEN|cloudflare_account_token/,
    );
  }
  const config = readInstallation(root);
  config.cloud = {
    account: "a".repeat(32),
    zone: "b".repeat(32),
    team: "acme.cloudflareaccess.com",
    idp: "c".repeat(32),
  };
  writeInstallation(root, config);
  for (const file of [
    "installation.auto.tfvars",
    "terraform.tfstate",
    "secrets.tfplan",
    ".env",
    "credentials.tfrc.json",
  ]) {
    writeFileSync(join(root, file), "synthetic-secret");
  }
  expect(archive(root)).toEqual(before);
  symlinkSync(join(root, ".env"), join(root, "modules", "alias.tf"));
  expect(() => archive(root)).toThrow(/symlink/);
});

// Upgrades must not overwrite changes or rely on the original machine's files.
test("a conflicting module stops refresh before any change, a partial refresh resumes", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-refresh-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "platform");
  await initialize(root, release, flags, true);
  const next = { ...release, version: "0.0.2", digest: "1".repeat(64) };
  const custom = join(root, "workspaces.tf");
  writeFileSync(custom, "# operator\n");
  const path = join(root, "modules/terroir-workspace/main.tf");
  const original = readFileSync(path);
  const version = join(root, "release.tf");
  const old = readFileSync(version, "utf8");
  writeFileSync(path, "# conflict\n");
  expect(() => refresh(root, next, false)).toThrow(/restore/);
  expect(readFileSync(version, "utf8")).toBe(old);
  writeFileSync(path, original);
  expect(refresh(root, next, true)).toContain("release.tf");
  expect(lockedRelease(root).version).toBe(release.version);
  writeFileSync(version, old.replace(release.version, next.version));
  refresh(root, next, false);
  expect(refresh(root, next, true)).toEqual([]);
  verifyInstallation(root, next);
  expect(readFileSync(custom, "utf8")).toBe("# operator\n");
  const config = readInstallation(root);
  writeFileSync(
    join(root, "terroir.json"),
    JSON.stringify({ ...config, recovery: "cloudflare-only", vault: undefined }),
  );
  expect(() => archive(root)).toThrow(/vault/);
});

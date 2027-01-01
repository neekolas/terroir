import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test, vi } from "vitest";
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

test("raising the request limit requires a verified route and survives an upgrade", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-limits-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "platform");
  await initialize(root, release, flags, true);
  const config = readInstallation(root);
  expect(config.maxBodyBytes).toBeUndefined();
  const maxBodyBytes = 134_217_728;
  const verifiedBodyLimitBytes = 200_000_000;
  const save = (settings: object) =>
    writeFileSync(join(root, "terroir.json"), JSON.stringify({ ...config, ...settings }));
  for (const settings of [
    { maxBodyBytes },
    { verifiedBodyLimitBytes },
    { maxBodyBytes: 0, verifiedBodyLimitBytes },
    { maxBodyBytes: "134217728", verifiedBodyLimitBytes },
    { maxBodyBytes: maxBodyBytes + 0.5, verifiedBodyLimitBytes },
    { maxBodyBytes, verifiedBodyLimitBytes: Number.MAX_SAFE_INTEGER + 1 },
    { maxBodyBytes, verifiedBodyLimitBytes: maxBodyBytes - 1 },
    { maxBodyBytes: 5_000_000_001, verifiedBodyLimitBytes: 5_000_000_001 },
  ]) {
    save(settings);
    expect(() => readInstallation(root)).toThrow(/verifiedBodyLimitBytes/);
  }
  save({ maxBodyBytes, verifiedBodyLimitBytes });
  verifyInstallation(root, release);
  const next = { ...release, version: "0.0.2", digest: "1".repeat(64) };
  refresh(root, next, false);
  verifyInstallation(root, next);
  expect(readInstallation(root)).toMatchObject({ maxBodyBytes, verifiedBodyLimitBytes });
});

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
  expect(body("workspaces.tf")).toContain('# module "api_prod"');
  expect(body("workspaces.tf")).toContain('#   workflow            = "platform.yml"');
  expect(body("workspaces.tf")).not.toMatch(/^ *main = /m);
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

test("default init pins the account and its workers.dev host in the generated Terraform", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-workers-dev-"));
  const root = join(dir, "platform");
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });
  const account = "a".repeat(32);
  const token = "synthetic-secret";
  vi.stubEnv("CLOUDFLARE_API_TOKEN", token);
  let subdomain = "not.a.label";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (
      url !== "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/subdomain" ||
      init.method !== "GET"
    )
      throw Error("Unexpected cloud operation");
    return Response.json({ success: true, result: { subdomain } });
  });
  const input = { account, org: flags.org, owner: flags.owner };
  await expect(initialize(root, release, input, true)).rejects.toThrow("workers.dev subdomain");
  expect(existsSync(root)).toBe(false);
  subdomain = "acme";
  const result = await initialize(root, release, input, true);
  const config = readInstallation(root);
  const host = config.prefix + "-control-plane.acme.workers.dev";
  expect(config.hostname).toBe(host);
  expect(config.workersDevAccount).toBe(account);
  expect(result.message).toContain(host);
  expect(JSON.stringify([result, config])).not.toContain(token);
  for (const file of ["backend.tf", "org.tf"])
    expect(readFileSync(join(root, file), "utf8")).toContain('"' + host + '"');
  verifyInstallation(root, release);
  config.cloud = { account, idp: "c".repeat(32), team: "acme.cloudflareaccess.com" };
  writeInstallation(root, config);
  expect(refresh(root, { ...release, version: "0.0.2" }, true)).toEqual([
    "release.tf",
    "terroir.lock.json",
  ]);
  config.workersDevAccount = config.cloud.account = "b".repeat(32);
  expect(() => writeInstallation(root, config)).toThrow("installation identity");
});

test("init locks the public Cloudflare provider ID without storing provider credentials", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-login-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "platform");
  const idp = "11111111-2222-3333-4444-555555555555";
  await expect(
    initialize(root, release, { ...flags, idp: "google-client.apps.googleusercontent.com" }, true),
  ).rejects.toThrow(/provider ID/);
  expect(existsSync(root)).toBe(false);
  await initialize(root, release, { ...flags, idp }, true);
  const config = readInstallation(root);
  expect(config.idp).toBe(idp);
  verifyInstallation(root, release);
  expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(
    "check-login --account ID --json",
  );
  writeFileSync(join(root, "terroir.json"), JSON.stringify({ ...config, idp: "a".repeat(32) }));
  expect(() => lockedRelease(root)).toThrow(/differs from the lock/);
});

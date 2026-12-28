import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { sha256Hex, publicKeyForSeed } from "../../packages/crypto/src/index.ts";
import type { Installation } from "./scaffold.ts";
import { recoveryFile } from "./recovery-file.ts";
import { checkVault, provisionVault, recoverSeed } from "./vault.ts";

const config = {
  id: "a".repeat(32),
  prefix: "terroir-aaaaaaaaaaaa",
  recovery: "infisical",
  vault: { project: "demo", environment: "test", path: "/terroir" },
} as Installation;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// The management API never returns Cloudflare values. A dropped reply can
// leave the only usable runtime key in the account with no local receipt.
test("resume after each vault accepts a write but loses the response", async () => {
  vi.stubEnv("INFISICAL_TOKEN", "vault-test");
  vi.stubEnv("INFISICAL_API_URL", "https://vault.example.org");
  let recovery: string | undefined;
  let lose = "escrow";
  const secrets = new Map<
    string,
    { id: string; name: string; comment: string; scopes: string[]; value: string }
  >();
  const receipts = new Map<string, string>();
  const journal = {
    get: (k: string) => receipts.get(k),
    async put(k: string, v: string) {
      if (receipts.has(k)) expect(receipts.get(k)).toBe(v);
      receipts.set(k, v);
    },
  };
  const args = [config, "cf-test", "a".repeat(32), "b".repeat(32), journal, "."] as const;
  vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
    const u = new URL(address);
    expect(init.redirect).toBe("manual");
    const auth = new Headers(init.headers).get("authorization");
    if (u.origin === "https://vault.example.org") {
      expect(auth).toBe("Bearer vault-test");
      if (init.method === "POST") {
        expect(recovery).toBeUndefined();
        const body = JSON.parse(String(init.body));
        expect(body.secretPath).toBe("/terroir");
        recovery = body.secretValue;
        if (lose === "escrow") return new Response(recovery, { status: 502 });
      }
      expect(u.searchParams.get("version")).toBe("1");
      return Response.json({
        secret: { secretValue: recovery, secretKey: u.pathname.split("/").at(-1), version: 1 },
      });
    }
    expect(u.origin).toBe("https://api.cloudflare.com");
    expect(auth).toBe("Bearer cf-test");
    if (u.pathname.endsWith("/quota"))
      return Response.json({
        success: true,
        result: { secrets: { quota: 2, usage: secrets.size } },
      });
    if (init.method === "POST") {
      const [entry] = JSON.parse(String(init.body));
      expect(secrets.has(entry.name)).toBe(false);
      secrets.set(entry.name, { ...entry, id: entry.name + "-id" });
      if (lose === "store") return new Response(entry.value, { status: 502 });
    }
    const result = Array.from(secrets.values(), ({ id, name, comment, scopes }) => ({
      id,
      name,
      comment,
      scopes,
      status: "active",
    }));
    return Response.json({ success: true, result });
  });
  await checkVault(...args);
  await expect(provisionVault(...args)).rejects.toThrow(/HTTP 502$/);
  expect(recovery).toBeTruthy();
  expect(secrets.size).toBe(0);
  lose = "store";
  await expect(provisionVault(...args)).rejects.toThrow(/HTTP 502$/);
  expect(secrets.size).toBe(1);
  lose = "";
  const done = await provisionVault(...args);
  expect(done.fingerprint).toBe(sha256Hex(publicKeyForSeed(recovery!)));
  expect(secrets.get(done.pqName)?.value).toBe(recovery);
  expect(secrets.get(done.hmacName)?.value).not.toBe(recovery);
  for (const { value } of secrets.values())
    expect(JSON.stringify([done, ...receipts])).not.toContain(value);
  await checkVault(...args);
  expect(await provisionVault(...args)).toEqual(done);
  secrets.delete(done.pqName);
  await expect(provisionVault(...args)).rejects.toThrow("missing or changed");
});

test("external recovery refuses a helper symlink into the platform root or a mismatched seed", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "terroir-helper-"));
  try {
    const root = join(tmp, "platform");
    mkdirSync(root);
    const exe = join(tmp, "read");
    const seed = Buffer.alloc(32).toString("base64");
    const cfg = { ...config, recovery: "external" as const };
    const expected = sha256Hex(publicKeyForSeed(seed));
    const script =
      '#!/bin/sh\n[ "$1" = read ] && [ "$#" = 2 ] && [ -z "$CLOUDFLARE_API_TOKEN" ] || exit 1\nprintf "%s\\n" "$TERROIR_VAULT_FIXTURE"\n';
    writeFileSync(exe, script, { mode: 0o700 });
    vi.stubEnv("TERROIR_VAULT_HELPER", exe);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "not-for-vault");
    vi.stubEnv("TERROIR_VAULT_FIXTURE", seed);
    expect(await recoverSeed(cfg, expected, root)).toBe(seed);
    await expect(recoverSeed(cfg, "a".repeat(64), root)).rejects.toThrow("does not match");
    writeFileSync(join(root, "helper"), script, { mode: 0o700 });
    symlinkSync(join(root, "helper"), join(tmp, "link"));
    vi.stubEnv("TERROIR_VAULT_HELPER", join(tmp, "link"));
    await expect(recoverSeed(cfg, expected, root)).rejects.toThrow("outside");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// A crash between file creation and recording the fingerprint must leave the
// original key usable. A new location must never overwrite an existing file.
test("file escrow is private, create-only and resumable after a lost receipt", async ({
  onTestFinished,
}) => {
  const tmp = mkdtempSync(join(tmpdir(), "terroir-escrow-"));
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, "platform");
  mkdirSync(root);
  const vault = recoveryFile(root, config.id, tmp + "/");
  const file = vault.path;
  expect(file).toMatch(/\/ws-[1-9A-HJ-NP-Za-km-z]{16}\.key$/);
  expect(recoveryFile(root, "b".repeat(32), tmp).path).not.toBe(file);
  const cfg = { ...config, vault: undefined, recovery: "file" as const };
  const records = new Map<string, string>();
  const journal = {
    get: (key: string) => records.get(key),
    async put(key: string, value: string) {
      if (key === "vaultFingerprint") throw new Error("interrupted");
      records.set(key, value);
    },
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method !== "GET") throw new Error("Unexpected cloud write");
    return Response.json({
      success: true,
      result: url.endsWith("/quota") ? { secrets: { quota: 2, usage: 0 } } : [],
    });
  });
  const args = [cfg, "test", "a".repeat(32), "b".repeat(32), journal, root, tmp] as const;
  await checkVault(...args);
  expect(existsSync(file)).toBe(false);
  await expect(provisionVault(...args)).rejects.toThrow("interrupted");
  const seed = readFileSync(file, "utf8").trim();
  const fingerprint = sha256Hex(publicKeyForSeed(seed));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(records.get("vaultAttempt0")).toBe(fingerprint);
  await expect(provisionVault(...args)).rejects.toThrow("interrupted");
  expect(records.has("vaultAttempt1")).toBe(false);
  await expect(vault.create("replacement")).rejects.toThrow("create");
  expect(await recoverSeed(cfg, fingerprint, root, tmp)).toBe(seed);
  await expect(recoverSeed(cfg, "0".repeat(64), root, tmp)).rejects.toThrow("does not match");
  symlinkSync(root, join(tmp, "alias"));
  expect(() => recoveryFile(root, cfg.id, join(tmp, "alias"))).toThrow("outside");
  expect(() => recoveryFile(root, cfg.id, file)).toThrow("directory");
  mkdirSync(join(tmp, "linked"));
  symlinkSync(file, recoveryFile(root, cfg.id, join(tmp, "linked")).path);
  await expect(recoverSeed(cfg, fingerprint, root, join(tmp, "linked"))).rejects.toThrow("regular");
  chmodSync(file, 0o644);
  await expect(recoverSeed(cfg, fingerprint, root, tmp)).rejects.toThrow("0600");
});

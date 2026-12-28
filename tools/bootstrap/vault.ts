import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { publicKeyForSeed, sha256Hex } from "../../packages/crypto/src/index.ts";
import { recoveryFile } from "./recovery-file.ts";
import { Halt, request } from "./probes.ts";
import type { Installation } from "./scaffold.ts";

type Journal = {
  get(key: string): string | undefined;
  put(key: string, value: string): Promise<void>;
};

type Escrow = {
  create(value: string): Promise<void>;
  read(): Promise<string | undefined>;
};

function fingerprint(value: string) {
  try {
    return sha256Hex(publicKeyForSeed(value));
  } catch {
    throw new Halt("Recovery vault returned an invalid state key. Check its location and version.");
  }
}

function helper(root: string) {
  const path = process.env.TERROIR_VAULT_HELPER;
  try {
    if (path && isAbsolute(path)) {
      const exe = realpathSync(path);
      const diff = relative(realpathSync(root), exe);
      if (diff.startsWith(".." + sep) || isAbsolute(diff)) {
        accessSync(exe, constants.X_OK);
        return exe;
      }
    }
  } catch {
    // Do not include caller-controlled paths in failures.
  }
  throw new Halt(
    "Set TERROIR_VAULT_HELPER to a trusted absolute executable outside the platform directory.",
  );
}

function external(name: string, root: string): Escrow {
  const exe = helper(root);
  function invoke(action: "create" | "read", input?: string) {
    // The executable, working directory and credentials come from the operator,
    // never from a Terraform checkout. Only the private pipes carry seed bytes.
    const result = spawnSync(exe, [action, name], {
      cwd: dirname(exe),
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key === "PATH" || key === "HOME" || key.startsWith("TERROIR_VAULT_"),
        ),
      ),
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 30_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024,
    });
    if (action === "read" && !result.error && result.status === 3) return undefined;
    if (result.error || result.status !== 0)
      throw new Halt(
        "Vault helper " + action + " failed. Inspect the original entry before resuming.",
      );
    return result.stdout.trim();
  }
  return {
    async create(seed) {
      invoke("create", seed + "\n");
    },
    async read() {
      return invoke("read");
    },
  };
}

export function infisicalOrigin() {
  const url = process.env.INFISICAL_API_URL ?? "https://us.infisical.com";
  if (
    !URL.canParse(url) ||
    !url.startsWith("https://") ||
    new URL(url).origin !== url.replace(/\/$/, "")
  )
    throw new Halt("Use an HTTPS origin for INFISICAL_API_URL.");
  return new URL(url).origin;
}

async function escrow(config: Installation, root: string, directory?: string): Promise<Escrow> {
  if (config.recovery === "file") return recoveryFile(root, config.id, directory);
  const name = "TERROIR_" + config.id.toUpperCase() + "_SEED_V1";
  if (config.recovery === "external") return external(name, root);
  if (config.recovery !== "infisical" || !config.vault)
    throw new Halt("This installation has no independent recovery vault.");
  const url = infisicalOrigin() + "/api/v4/secrets/" + name;
  const token =
    process.env.INFISICAL_TOKEN ||
    (await (await import("./prompt.ts")).secret("Infisical access token"));
  const { project, environment, path } = config.vault;
  const location = { projectId: project, environment, secretPath: path, type: "shared" };
  return {
    async create(secretValue) {
      const response = await request(url, token, { ...location, secretValue });
      if (!response.ok)
        throw new Halt(
          "Unable to create the Infisical entry. Check the selected folder, permissions and existing entries. HTTP " +
            response.status,
        );
    },
    async read() {
      const params = new URLSearchParams({
        ...location,
        version: "1",
        includeImports: "false",
        expandSecretReferences: "false",
      });
      const response = await request(url + "?" + params, token);
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new Halt(
          "Cannot read version 1 of the Infisical recovery key. HTTP " + response.status,
        );
      const { secret } = await response.json<{
        secret?: {
          version: number;
          secretKey: string;
          secretValue: string;
          secretValueHidden?: boolean;
        };
      }>();
      if (secret?.version !== 1 || secret.secretKey !== name || secret.secretValueHidden)
        throw new Halt("Check the original Infisical entry and read permissions.");
      return secret.secretValue;
    },
  };
}

async function verified(vault: Escrow, expected: string) {
  const seed = await vault.read();
  if (!seed || fingerprint(seed) !== expected)
    throw new Halt("Recovery key does not match the installation. Check the vault location.");
  return seed;
}

// A journal write and the escrow create are separate commits. Record only a
// public fingerprint before each create. On retry, read the exact entry first.
// Only an explicitly absent entry permits another create-only operation.
async function escrowNewSeed(vault: Escrow, journal: Journal) {
  const attempts = new Set<string>();
  let index = 0;
  while (journal.get("vaultAttempt" + index)) {
    attempts.add(journal.get("vaultAttempt" + index)!);
    index++;
  }
  if (index) {
    const original = await vault.read();
    if (original !== undefined) {
      if (!attempts.has(fingerprint(original)))
        throw new Halt(
          "Existing recovery entry conflicts with the installation. Check the vault location.",
        );
      return original;
    }
  }
  const seed = randomBytes(32).toString("base64");
  const expected = fingerprint(seed);
  await journal.put("vaultAttempt" + index, expected);
  await vault.create(seed);
  return verified(vault, expected);
}

export async function recoverSeed(
  config: Installation,
  expectedFingerprint: string,
  root: string,
  directory?: string,
) {
  return verified(await escrow(config, root, directory), expectedFingerprint);
}

type Metadata = { name: string; id: string; status: string; scopes?: string[]; comment?: string };
type Envelope<T> = { success: boolean; result: T; result_info?: { total_pages?: number } };

function cloudflare(token: string, account: string, store?: string) {
  if (!/^[a-f0-9]{32}$/.test(account) || (store !== undefined && !/^[a-f0-9-]{32,36}$/.test(store)))
    throw new Halt("Check Cloudflare account and store IDs.");
  const base = "https://api.cloudflare.com/client/v4/accounts/" + account + "/secrets_store";
  const collection = "/stores/" + store + "/secrets";
  async function call<T>(path: string, body?: unknown) {
    const response = await request(base + path, token, body);
    if (!response.ok)
      throw new Halt(
        "Check Cloudflare Secrets Store permissions and quota. HTTP " + response.status,
      );
    const data = await response.json<Envelope<T>>();
    if (!data.success) throw new Halt("Secrets Store operation unavailable. Check account access.");
    return data;
  }
  return {
    async capacity(needed: number) {
      if (!needed) return;
      const {
        result: {
          secrets: { quota, usage },
        },
      } = await call<{ secrets: { quota: number; usage: number } }>("/quota");
      if (!(quota - usage >= needed))
        throw new Halt("Cloudflare Secrets Store needs " + needed + " more free entries.");
    },
    async inspect(prefix: string) {
      const entries: Metadata[] = [];
      if (store) {
        for (let page = 1; ; page++) {
          const data = await call<Metadata[]>(
            collection + "?search=" + encodeURIComponent(prefix) + "&page=" + page,
          );
          entries.push(...data.result);
          if (page >= (data.result_info?.total_pages ?? 1)) break;
          if (page >= 100) throw new Halt("Unexpected Secrets Store pagination.");
        }
      }
      return entries;
    },
    async create(name: string, value: string, comment: string) {
      await call(collection, [{ name, value, scopes: ["workers"], comment }]);
    },
  };
}

function names(config: Installation) {
  return {
    pqName: config.prefix + "-pq-kek-priv-v1",
    hmacName: config.prefix + "-signed-url-hmac",
  };
}

function inspect(config: Installation, entries: Metadata[], journal: Journal) {
  const pending = journal.get("vaultPending");
  function find(name: string, key: string) {
    const matches = entries.filter((e) => e.name === name);
    const entry = matches[0];
    const id = journal.get(key);
    if (id && entry?.id !== id)
      throw new Halt(
        "A recorded runtime secret is missing or changed. Restore the original entry.",
      );
    if (!entry) return;
    if (
      !pending ||
      matches.length !== 1 ||
      !entry.id ||
      entry.comment !== "Terroir " + pending ||
      entry.scopes?.length !== 1 ||
      entry.scopes[0] !== "workers" ||
      !["pending", "active"].includes(entry.status)
    )
      throw new Halt(
        "Runtime secret conflicts with the installation record. Inspect Secrets Store before continuing.",
      );
    return entry;
  }
  const { pqName, hmacName } = names(config);
  return { pq: find(pqName, "vaultPqId"), hmac: find(hmacName, "vaultHmacId") };
}

export async function checkVault(
  config: Installation,
  token: string,
  account: string,
  store: string | undefined,
  journal: Journal,
  root: string,
  directory?: string,
) {
  const api = cloudflare(token, account, store);
  const { pq, hmac } = inspect(config, await api.inspect(config.prefix), journal);
  if (!pq) {
    if (config.recovery === "file") {
      const vault = recoveryFile(root, config.id, directory);
      const prior = journal.get("vaultFingerprint");
      if (prior) await verified(vault, prior);
      else if (!journal.get("vaultAttempt0")) await vault.checkNew();
    }
    if (config.recovery === "external") helper(root);
    if (config.recovery === "infisical") infisicalOrigin();
  }
  await api.capacity(Number(!pq) + Number(!hmac));
}

export async function provisionVault(
  config: Installation,
  token: string,
  account: string,
  store: string,
  journal: Journal,
  root: string,
  directory?: string,
) {
  const api = cloudflare(token, account, store);
  const info = async () => inspect(config, await api.inspect(config.prefix), journal);
  const { pqName, hmacName } = names(config);
  let { pq, hmac } = await info();
  const prior = journal.get("vaultFingerprint");
  const pending = journal.get("vaultPending") ?? randomUUID();
  const comment = "Terroir " + pending;
  if (!prior && (pq || hmac))
    throw new Halt("The vault creation record is incomplete. Check the original installation.");
  if (!pq) {
    let seed: string;
    if (prior) {
      // An acknowledged escrow write can be the last thing that happened.
      // Never replace a missing key or start a second escrow after a timeout.
      seed = await recoverSeed(config, prior, root, directory);
    } else {
      seed =
        config.recovery === "cloudflare-only"
          ? randomBytes(32).toString("base64")
          : await escrowNewSeed(await escrow(config, root, directory), journal);
      await journal.put("vaultFingerprint", fingerprint(seed));
    }
    if (!journal.get("vaultPending")) await journal.put("vaultPending", pending);
    await api.create(pqName, seed, comment);
  }
  if (!hmac) await api.create(hmacName, randomBytes(32).toString("base64"), comment);
  for (let i = 0; i < 15; i++) {
    ({ pq, hmac } = await info());
    if (pq?.status === "active" && hmac?.status === "active") {
      await journal.put("vaultPqId", pq.id);
      await journal.put("vaultHmacId", hmac.id);
      return { fingerprint: journal.get("vaultFingerprint")!, pqName, hmacName };
    }
    await delay(1000);
  }
  throw new Halt("Waiting for Secrets Store activation. Resume the same installation.");
}

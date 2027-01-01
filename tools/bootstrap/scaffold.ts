import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import type { CliStatus } from "../../apps/cli/src/cli-types.ts";
import { isNewerRelease, isRelease } from "../../packages/domain/src/release.ts";
import { agentInstructions } from "./agent-instructions.ts";
import { accountSubdomain, isWorkersDev, workersHostname } from "./hostname.ts";
import { cloudToken } from "./prompt.ts";
import { cloudflare } from "./provision-api.ts";
import { Halt } from "./probes.ts";
import { platformArchive, regular, replaceFile, sha256, terraformFiles } from "./refresh.ts";
import type { Release } from "./runtime.ts";
import { generated, gitignore, modules, starter, templates } from "./scaffold-template.ts";

export interface Installation {
  id: string;
  prefix: string;
  hostname: string;
  workersDevAccount?: string;
  organization: string;
  owner: string;
  idp?: string;
  // Deployment settings can change on upgrade without changing the installation ID.
  maxBodyBytes?: number;
  verifiedBodyLimitBytes?: number;
  recovery: "infisical" | "external" | "file" | "cloudflare-only";
  vault?: { project: string; environment: string; path: string };
  // Whether Access admits only sign-ins with MFA. Without a value it does,
  // because projects from before this setting were installed that way.
  mfa?: "required" | "optional";
  cloud?: {
    account: string;
    zone?: string;
    team: string;
    idp: string;
    store?: string;
    db?: string;
    fingerprint?: string;
    deployed?: boolean;
  };
}

const configFile = "terroir.json";
const lockFile = "terroir.lock.json";
const hex = /^[a-f0-9]{64}$/;
const identifier = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;
const slug = /^[\w-]{1,128}$/;
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const encode = (data: unknown) => JSON.stringify(data, null, 2) + "\n";

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Halt(message);
}
function fields(v: unknown, names: string[]) {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => names.includes(k))
  );
}
function matches(v: unknown, pattern: RegExp) {
  return typeof v === "string" && pattern.test(v);
}
function validate(config: Installation) {
  check(
    fields(config, [
      "id",
      "prefix",
      "hostname",
      "workersDevAccount",
      "organization",
      "owner",
      "idp",
      "maxBodyBytes",
      "verifiedBodyLimitBytes",
      "recovery",
      "vault",
      "mfa",
      "cloud",
    ]) &&
      matches(config.id, /^[a-f0-9]{32}$/) &&
      config.prefix === "terroir-" + config.id.slice(0, 12),
    "Invalid installation identity or unexpected fields in terroir.json.",
  );
  check(
    matches(config.hostname, hostname) && config.hostname.length <= 253,
    "Supply a hostname such as tf.example.org without a URL scheme or path.",
  );
  if (config.workersDevAccount !== undefined) {
    check(
      matches(config.workersDevAccount, /^[a-f0-9]{32}$/) &&
        config.hostname ===
          workersHostname(config.prefix + "-control-plane", config.hostname.split(".")[1]),
      "Unexpected workers.dev account or hostname. Restore terroir.json.",
    );
  } else check(!isWorkersDev(config.hostname), "Omit --hostname to use workers.dev.");
  check(
    matches(config.organization, slug),
    "Use letters, numbers, underscores or hyphens for the organization.",
  );
  check(
    matches(config.owner, /^[a-zA-Z0-9_+.%-]+@[^@]+$/) &&
      config.owner.length <= 254 &&
      hostname.test(config.owner.split("@")[1]),
    "Supply the owner's Access email address.",
  );
  check(
    ["infisical", "external", "file", "cloudflare-only"].includes(config.recovery),
    "Choose --recovery cloudflare-only, infisical, external or file.",
  );
  check(
    config.mfa === undefined || config.mfa === "required" || config.mfa === "optional",
    "Choose required or optional for mfa.",
  );
  const { maxBodyBytes, verifiedBodyLimitBytes } = config;
  if (maxBodyBytes !== undefined || verifiedBodyLimitBytes !== undefined) {
    // Cloudflare's self-service request ceiling is 5 GB. A specific route
    // can be substantially smaller, including a proxy in front of the zone.
    check(
      maxBodyBytes !== undefined &&
        verifiedBodyLimitBytes !== undefined &&
        Number.isSafeInteger(maxBodyBytes) &&
        Number.isSafeInteger(verifiedBodyLimitBytes) &&
        maxBodyBytes >= 95 * 1024 * 1024 &&
        maxBodyBytes <= 5_000_000_000 &&
        maxBodyBytes <= verifiedBodyLimitBytes,
      "Set maxBodyBytes to 99614720–5000000000 bytes and verifiedBodyLimitBytes to the lowest verified limit across the hostname and all proxies. Both must be whole numbers. Do not exceed the verified limit.",
    );
  }
  const { vault, cloud } = config;
  check(
    config.idp === undefined ||
      (matches(config.idp, identifier) && (!cloud || config.idp === cloud.idp)),
    "Supply the Cloudflare Zero Trust identity provider ID with --idp. It must match the installed provider.",
  );
  if (config.recovery === "infisical") {
    check(
      vault &&
        fields(vault, ["project", "environment", "path"]) &&
        matches(vault.project, slug) &&
        matches(vault.environment, slug) &&
        matches(vault.path, /^\/(?:[\w-]+(?:\/[\w-]+)*)?$/),
      "Supply the Infisical project ID, environment slug and folder path starting with /.",
    );
  } else check(vault === undefined, "Only Infisical accepts project, environment and path.");
  if (cloud !== undefined) {
    check(
      fields(cloud, ["account", "zone", "team", "idp", "store", "db", "fingerprint", "deployed"]) &&
        [cloud.account, cloud.idp].every((value) => matches(value, identifier)) &&
        (config.workersDevAccount
          ? cloud.zone === undefined && cloud.account === config.workersDevAccount
          : matches(cloud.zone, identifier)) &&
        matches(cloud.team, /^[a-z0-9-]+\.cloudflareaccess\.com$/) &&
        (cloud.db === undefined || matches(cloud.db, identifier)) &&
        (cloud.store === undefined || matches(cloud.store, identifier)) &&
        (cloud.fingerprint === undefined || matches(cloud.fingerprint, hex)) &&
        (cloud.deployed === undefined || typeof cloud.deployed === "boolean"),
      "Unexpected Cloudflare identifiers in terroir.json.",
    );
  }
}

function load<T>(root: string, file: string): T {
  check(
    lstatSync(root, { throwIfNoEntry: false })?.isDirectory(),
    "Expected a regular installation directory.",
  );
  const bytes = regular(root, file);
  check(
    bytes && bytes.length < 65536,
    "Missing or invalid " + file + ". Restore it from the reviewed platform repository.",
  );
  try {
    return JSON.parse(bytes.toString());
  } catch {
    throw new Halt("Invalid JSON in " + file);
  }
}

export function readInstallation(root: string): Installation {
  const config = load<Installation>(root, configFile);
  validate(config);
  return config;
}

function identity(c: Installation) {
  return sha256(
    JSON.stringify([
      c.id,
      c.prefix,
      c.hostname,
      c.organization,
      c.owner,
      c.recovery,
      c.vault?.project,
      c.vault?.environment,
      c.vault?.path,
      // Keep the original lock digest for existing custom domains.
      ...(c.workersDevAccount ? [c.workersDevAccount] : []),
      ...(c.idp ? [c.idp] : []),
    ]),
  );
}

export function writeInstallation(root: string, config: Installation) {
  validate(config);
  check(
    identity(config) === identity(readInstallation(root)),
    "Do not change the installation identity.",
  );
  replaceFile(join(root, configFile), encode(config));
}

interface Lock {
  installation: string;
  release: Release;
  files: Record<string, string>;
}

type ReleaseInfo = Release & {
  source?: "checkout" | "published";
  commit?: string;
  cliSha256?: string;
  runtimeSha256?: string;
  modulesSha256?: string;
};
function validateRelease(r: ReleaseInfo) {
  check(
    fields(r, [
      "version",
      "source",
      "publicKey",
      "digest",
      "runnerImage",
      "commit",
      "cliSha256",
      "runtimeSha256",
      "modulesSha256",
    ]) &&
      isRelease(r.version) &&
      (r.source === undefined || r.source === "published" || r.source === "checkout") &&
      r.publicKey === null &&
      matches(r.digest, hex) &&
      (r.commit === undefined || matches(r.commit, /^[a-f0-9]{40}$/)) &&
      [r.cliSha256, r.runtimeSha256, r.modulesSha256].every(
        (v) => v === undefined || matches(v, hex),
      ) &&
      (r.runnerImage === undefined ||
        matches(r.runnerImage, /^ghcr\.io\/neekolas\/terroir-runner@sha256:[0-9a-f]{64}$/)),
    "Invalid release. Use an exact published version or a reviewed source build.",
  );
}

// Optional metadata like the runner image is omitted for source builds.
function normalized(release: Release): Release {
  validateRelease(release);
  return JSON.parse(encode(release));
}

function lock(root: string) {
  const data = load<Lock>(root, lockFile);
  check(
    fields(data, ["release", "files", "installation"]) &&
      fields(data.files, generated) &&
      generated.every((name) => matches(data.files[name], hex)),
    "Invalid managed file list in terroir.lock.json.",
  );
  check(
    data.installation === identity(readInstallation(root)),
    "The installation identity, login provider or recovery vault differs from the lock.",
  );
  validateRelease(data.release);
  return data;
}

export function lockedRelease(root: string): Release {
  return lock(root).release;
}

function hashes(files: Record<string, string>) {
  return Object.fromEntries(generated.map((name) => [name, sha256(files[name])]));
}

function verifyFiles(root: string, files: Record<string, string>) {
  for (const name of generated) {
    const bytes = regular(root, name);
    check(
      bytes && sha256(bytes) === files[name],
      "Review and restore the managed file " + name + ".",
    );
  }
}

export function verifyInstallation(root: string, release: Release) {
  const old = lock(root);
  check(
    isDeepStrictEqual(old.release, normalized(release)),
    "Use the exact CLI release pinned in terroir.lock.json.",
  );
  const expected = hashes(templates(readInstallation(root), release.version));
  check(
    isDeepStrictEqual(expected, old.files),
    "The release templates or installation inputs differ from the lock.",
  );
  verifyFiles(root, expected);
}

// Preflight the complete diff before writing. On resume each file may match its
// previous digest or the proposed release. Nothing else can be overwritten.
export function refresh(root: string, release: Release, dryRun: boolean) {
  release = normalized(release);
  const old = lock(root);
  const files = templates(readInstallation(root), release.version);
  const next = { installation: old.installation, release, files: hashes(files) };
  const same = isDeepStrictEqual(old.release, release);
  check(
    same || isNewerRelease(release.version, old.release.version),
    "Use a newer release. The installed version cannot change in place.",
  );
  const changes: string[] = [];
  for (const name of generated) {
    const bytes = regular(root, name);
    check(bytes, "Restore missing managed file " + name);
    const actual = sha256(bytes);
    if (actual === next.files[name]) continue;
    check(!same && actual === old.files[name], "Review and restore the managed file " + name + ".");
    changes.push(name);
  }
  if (!isDeepStrictEqual(old, next)) {
    check(!same, "Review the release lock before upgrading.");
    changes.push(lockFile);
    if (!dryRun) {
      for (const name of changes)
        replaceFile(join(root, name), name === lockFile ? encode(next) : files[name]);
    }
  }
  return changes;
}

export function uploadFiles(root: string): string[] {
  verifyFiles(root, lock(root).files);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    check(!entry.isSymbolicLink(), "Remove symlinks from the installation directory.");
  }
  const entries = terraformFiles(root);
  for (const name of entries) {
    check(
      !/(?:^|\/)(?:\.env|credentials\.|\.terraformrc)|\.(?:tfstate|tfplan|tfvars|tfrc|pem|key|bak|backup)(?:\.|$)/i.test(
        name,
      ),
      "Remove credentials, state, plans or backups disguised as Terraform files.",
    );
    if (modules.some((m) => name.startsWith(dirname(m) + "/"))) {
      check(modules.includes(name), "Move extra Terraform files out of bundled modules.");
    }
  }
  return entries;
}

export function archive(root: string) {
  const bytes = platformArchive(root, uploadFiles(root));
  // The gzip OS field varies by host. Keep exactly the same bytes when a
  // review on one machine is resumed from a clean clone on another.
  bytes[9] = 255;
  return bytes;
}

export async function initialize(
  root: string,
  release: ReleaseInfo,
  flags: Record<string, string | undefined>,
  json: boolean,
): Promise<CliStatus> {
  root = resolve(root);
  validateRelease(release);
  check(
    !lstatSync(root, { throwIfNoEntry: false }) &&
      !lstatSync(root + ".private", { throwIfNoEntry: false }),
    "Choose a new directory. If resuming, run status on the existing installation.",
  );
  const interactive = !json && process.stdin.isTTY && process.stderr.isTTY;
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stderr })
    : undefined;
  async function ask(flag: string, label: string, fallback?: string) {
    if (flags[flag] !== undefined) return flags[flag].trim();
    const answer =
      rl && (await rl.question(label + (fallback ? " [" + fallback + "]" : "") + "  ")).trim();
    if (answer) return answer;
    if (fallback) return fallback;
    throw new Halt("Supply --" + flag + " or run init in a terminal.");
  }
  const id = randomBytes(16).toString("hex");
  let config: Installation;
  try {
    const hostname = flags.hostname?.trim().toLowerCase();
    const workersDevAccount =
      hostname === undefined
        ? await ask(
            "account",
            "Cloudflare account ID for workers.dev",
            process.env.CLOUDFLARE_ACCOUNT_ID,
          )
        : undefined;
    if (workersDevAccount !== undefined)
      check(
        /^[a-f0-9]{32}$/.test(workersDevAccount),
        "Supply the Cloudflare account ID with --account.",
      );
    const organization = await ask("org", "Organization");
    const owner = (await ask("owner", "First owner email")).toLowerCase();
    if (interactive && !flags.recovery)
      console.error(
        "Cloudflare stores the key that unlocks your state. Choose a vault or file if you need an independent backup.",
      );
    const recovery = await ask(
      "recovery",
      "Recovery (cloudflare-only, infisical, external, file)",
      "cloudflare-only",
    );
    check(
      recovery === "infisical" ||
        recovery === "external" ||
        recovery === "file" ||
        recovery === "cloudflare-only",
      "Choose --recovery cloudflare-only, infisical, external or file.",
    );
    const mfa = flags.mfa?.trim() ?? "optional";
    check(mfa === "required" || mfa === "optional", "Choose --mfa required or optional.");
    config = {
      id,
      prefix: "terroir-" + id.slice(0, 12),
      hostname: hostname ?? "",
      workersDevAccount,
      organization,
      owner,
      recovery,
      mfa,
    };
    if (flags.idp !== undefined) config.idp = flags.idp.trim();
    if (recovery === "infisical") {
      config.vault = {
        project: await ask("vault-project", "Infisical project ID"),
        environment: await ask("vault-env", "Environment", "prod"),
        path: await ask("vault-path", "Existing folder", "/"),
      };
    } else
      check(
        !["vault-project", "vault-env", "vault-path"].some((name) => flags[name] !== undefined),
        "Only Infisical accepts project, environment and path.",
      );
  } finally {
    rl?.close();
  }
  // Close readline before reading the hidden token, so it cannot echo it.
  if (config.workersDevAccount) {
    const api = cloudflare(await cloudToken());
    const subdomain = await accountSubdomain(api, config.workersDevAccount);
    config.hostname = workersHostname(config.prefix + "-control-plane", subdomain);
  }
  validate(config);
  const managed = templates(config, release.version);
  const files: Record<string, string> = {
    ...managed,
    "workspaces.tf": starter(),
    ".gitignore": gitignore(),
    ".gitattributes":
      "*.tf text eol=lf\n*.tf.json text eol=lf\n*.hcl text eol=lf\n.terraformignore text eol=lf\n",
    "AGENTS.md": agentInstructions,
    [configFile]: encode(config),
    [lockFile]: encode({ installation: identity(config), release, files: hashes(managed) }),
  };
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(root);
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { flag: "wx" });
  }
  const warning =
    config.recovery === "cloudflare-only"
      ? " Cloudflare holds the only key. If you lose it, you cannot recover encrypted state."
      : config.recovery === "file"
        ? " At install, supply --recovery-dir DIR on protected storage outside this project. It will contain the plaintext recovery key."
        : "";
  return {
    phase: "prepared",
    desired: release.version,
    running: null,
    digest: release.digest,
    blockers: [],
    nextCommand:
      (release.source === "checkout" ? "terroir" : "npx @terroir-infra/cli@" + release.version) +
      " install '" +
      root.replaceAll("'", "'\\''") +
      "'",
    message:
      "Created " +
      root +
      " for " +
      config.hostname +
      ". Edit workspaces.tf or keep the starter." +
      warning,
  };
}

// Run from the trusted Terroir checkout. The generated repository is a
// separate Terraform root. Keep all operator secrets in its private sibling.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { publicKeyForSeed } from "../../packages/crypto/src/index.ts";

const [step, target, fingerprint] = process.argv.slice(2);
if (!target)
  throw new Error(
    "Usage: node tools/bootstrap/index.ts <init|infra|seed|deploy|domain|org|org-owner|revoke|cutover|verify|gateway> <directory> [key fingerprint]",
  );
process.umask(0o077);
const repo = resolve(import.meta.dirname, "../..");
const template = join(repo, "infra/bootstrap");
const root = resolve(target);
const vault = root + ".private";
const privatePath = (name: string) => join(vault, name);
const read = (name: string) => readFileSync(privatePath(name), "utf8");
const save = (name: string, value: string) =>
  writeFileSync(privatePath(name), value, { mode: 0o600, flag: "wx" });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const publicId = (seed: string) => hash(publicKeyForSeed(seed));
const base = { PATH: process.env.PATH, HOME: process.env.HOME, CHECKPOINT_DISABLE: "1" };
const local = { ...base, HOME: vault };
const cloud = () => {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("Set CLOUDFLARE_API_TOKEN for this operation.");
  return { ...base, CLOUDFLARE_API_TOKEN: token };
};

function init() {
  if (existsSync(root) || existsSync(vault))
    throw new Error("Choose a new path for the repository and its private sibling.");
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(vault, { mode: 0o700 });
  save(".gitignore", "*\n");
  cpSync(template, root, {
    recursive: true,
    filter: (path) => {
      const name = basename(path);
      return (
        name !== ".terraform" &&
        (name === "bootstrap" ||
          name === "modules" ||
          name === "release" ||
          name.startsWith("terroir-") ||
          name === "account-token" ||
          [
            ".gitignore",
            ".terraformignore",
            ".terraform.lock.hcl",
            "installation.auto.tfvars.example",
          ].includes(name) ||
          name.endsWith(".tf"))
      );
    },
  });
  for (const file of ["domain.tf", "org.tf"]) renameSync(join(root, file), privatePath(file));
  copyFileSync(
    join(root, "installation.auto.tfvars.example"),
    join(root, "installation.auto.tfvars"),
  );
  const seed = randomBytes(32).toString("base64");
  save("pq-seed", seed);
  console.log("Escrow the private pq-seed file offline. Public key SHA-256", publicId(seed));
}

function terraform(args: string[], env: NodeJS.ProcessEnv = local) {
  execFileSync("terraform", args, { cwd: root, env, stdio: "inherit" });
}

function capture(args: string[]) {
  // A thrown execFileSync error includes stdout, possibly the full state.
  const result = spawnSync("terraform", args, {
    cwd: root,
    env: local,
    encoding: "utf8",
    maxBuffer: 100 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(
      "Unable to read Terraform " + args[0] + ". Check the backend and operator session.",
    );
  try {
    return args[0] === "state" ? snapshot(result.stdout) : JSON.parse(result.stdout);
  } catch {
    throw new Error("Invalid JSON from Terraform.");
  }
}

function apply(file?: string, token?: string) {
  if (file && existsSync(privatePath(file))) {
    if (existsSync(join(root, file))) throw new Error("Refusing to overwrite " + file);
    renameSync(privatePath(file), join(root, file));
  }
  terraform(["init", "-lockfile=readonly"]);
  terraform(["apply"], {
    ...cloud(),
    HOME: vault,
    ...(token ? { TF_VAR_management_token: token } : {}),
  });
}

function bindings(): Record<string, string> {
  const values = capture(["output", "-json", "bindings"]);
  // Never forward arbitrary environment variables from state to a build.
  const env: Record<string, string> = {};
  for (const key of [
    "CLOUDFLARE_ACCOUNT_ID",
    "WORKER_NAME",
    "GATEWAY_NAME",
    "D1_DATABASE_ID",
    "D1_DATABASE_NAME",
    "SECRETS_STORE_ID",
    "PQ_KEK_SECRET_NAME",
    "STATE_BUCKET_NAME",
    "ARTIFACTS_BUCKET_NAME",
    "AUDIT_BUCKET_NAME",
    "APP_ORIGIN",
    "ORG_NAME",
    "ACCESS_TEAM_DOMAIN",
    "ACCESS_AUD",
    "OWNER_EMAIL",
    "MAX_BODY_BYTES",
    "RUN_RETENTION_DAYS",
  ]) {
    if (typeof values[key] !== "string" || !values[key]) throw new Error("Missing binding " + key);
    env[key] = values[key];
  }
  if (
    !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(env.APP_ORIGIN) ||
    !/^[\w-]+$/.test(env.ORG_NAME)
  )
    throw new Error("Invalid installation identity.");
  return env;
}

async function request(url: string, token: string, body?: unknown) {
  return fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function seed(env: Record<string, string>) {
  if (existsSync(privatePath("seeded"))) throw new Error("Seed already uploaded.");
  const value = read("pq-seed");
  if (fingerprint !== publicId(value))
    throw new Error("Supply the escrowed key's public SHA-256 fingerprint.");
  const { CLOUDFLARE_ACCOUNT_ID: account, SECRETS_STORE_ID: store, PQ_KEK_SECRET_NAME: name } = env;
  if (![account, store].every((id) => /^[0-9a-f-]{32,36}$/.test(id)))
    throw new Error("Unexpected account or store ID.");
  // cf accepts this body as an argument. Send directly over HTTPS instead
  // to avoid disclosing the seed to the process list or command history.
  const response = await request(
    "https://api.cloudflare.com/client/v4/accounts/" +
      account +
      "/secrets_store/stores/" +
      store +
      "/secrets",
    cloud().CLOUDFLARE_API_TOKEN,
    [{ name, scopes: ["workers"], value }],
  );
  if (!response.ok || !((await response.json()) as { success: boolean }).success)
    throw new Error(
      "Seed creation failed. Inspect store metadata before retrying. HTTP " + response.status,
    );
  save("seeded", JSON.stringify(env));
}

function cf(app: string, args: string[], env: Record<string, string>) {
  execFileSync(join(repo, "node_modules/.bin/cf"), args, {
    cwd: join(repo, "apps", app),
    env: { ...cloud(), ...env },
    stdio: "inherit",
  });
}

const deploy = ["deploy", "--mode", "production", "--no-provision"];

function deployInitial(env: Record<string, string>) {
  if (!isDeepStrictEqual(JSON.parse(read("seeded")), env))
    throw new Error("Deployment bindings changed since seeding.");
  execFileSync("pnpm", ["--filter", "@terroir/web", "--fail-if-no-match", "build"], {
    cwd: repo,
    env: base,
    stdio: "inherit",
  });
  cf(
    "control-plane",
    [
      "d1",
      "migrations",
      "apply",
      env.D1_DATABASE_ID,
      "--dir",
      "./migrations",
      "--mode",
      "production",
    ],
    env,
  );
  cf("oidc-gateway", deploy, env);
  if (!existsSync(privatePath("worker.json")) && !existsSync(privatePath("boot"))) {
    const boot = "tfc_boot_" + randomBytes(32).toString("base64url");
    save("boot", boot);
    save(
      "worker.json",
      JSON.stringify({
        SIGNED_URL_HMAC_SECRET: randomBytes(32).toString("base64"),
        BOOTSTRAP_TOKEN_HASH: hash(boot),
        BOOTSTRAP_TOKEN_EXPIRES_AT: String(Math.floor(Date.now() / 1000) + 7200),
      }),
    );
  }
  cf(
    "control-plane",
    [
      ...deploy,
      "--secrets-file",
      privatePath("worker.json"),
      "--containers-rollout",
      "gradual",
      "--durable-objects-code-update-mode",
      "deferred",
    ],
    env,
  );
}

async function revoke(token: string) {
  const { APP_ORIGIN } = JSON.parse(read("seeded"));
  const response = await request(APP_ORIGIN + "/api/v1/admin/bootstrap/revoke", token, {});
  if (response.status !== 204)
    throw new Error(
      "Revocation not confirmed. Inspect the grant and recover with an owner login. HTTP " +
        response.status,
    );
  if (!existsSync(privatePath("revoked"))) save("revoked", "true");
  if (existsSync(privatePath("boot"))) unlinkSync(privatePath("boot"));
}

// Never renew the day-zero credential. An owner can repeat the authenticated
// revoke even if the bearer expired or the original acknowledgement was lost.
async function revokeAsOwner(env: Record<string, string>): Promise<string> {
  if (existsSync(privatePath("before.tfstate")) || backendType() !== "local")
    throw new Error("Migration already started. Inspect both heads before resuming.");
  if (env.APP_ORIGIN !== JSON.parse(read("seeded")).APP_ORIGIN)
    throw new Error("Unexpected bootstrap host.");
  const auth = ownerToken(env);
  await revoke(auth);
  return auth;
}

function ownerToken(env: Record<string, string>): string {
  const hostname = new URL(env.APP_ORIGIN).hostname;
  const path = ".terraform.d/credentials.tfrc.json";
  if (!existsSync(privatePath(path))) terraform(["login", hostname]);
  const auth = JSON.parse(read(path)).credentials?.[hostname]?.token;
  if (typeof auth !== "string" || !auth.startsWith("tfc_u_"))
    throw new Error("Missing owner login for this host.");
  return auth;
}

function backendType() {
  return JSON.parse(readFileSync(join(root, ".terraform", "terraform.tfstate"), "utf8")).backend
    ?.type;
}

async function cutover(env: Record<string, string>) {
  const workspace = capture(["output", "-json", "workspace_ids"])["platform-bootstrap"];
  if (typeof workspace !== "string" || !/^ws-[a-zA-Z0-9_-]+$/.test(workspace))
    throw new Error("Complete the organization apply before migrating.");
  const hostname = new URL(env.APP_ORIGIN).hostname;
  const auth = await revokeAsOwner(env);
  const url = env.APP_ORIGIN + "/api/v2/workspaces/" + encodeURIComponent(workspace);
  const response = await request(url, auth);
  if (!response.ok) throw new Error("Owner cannot access bootstrap workspace.");
  const { data } = (await response.json()) as {
    data: { id: string; attributes: { name: string } };
  };
  if (
    data.id !== workspace ||
    data.attributes.name !== "platform-bootstrap" ||
    (await request(url + "/current-state-version", auth)).status !== 404
  )
    throw new Error(
      "Expected the original, empty platform-bootstrap workspace. Inspect before migration.",
    );
  save("before.tfstate", readFileSync(join(root, "terraform.tfstate"), "utf8"));
  renameSync(join(root, "backend.tf"), privatePath("backend.tf"));
  writeFileSync(
    join(root, "backend.tf"),
    `terraform {
  cloud {
    hostname     = "${hostname}"
    organization = "${env.ORG_NAME}"
    workspaces {
      name = "platform-bootstrap"
    }
  }
}
`,
    { flag: "wx" },
  );
  terraform(["init", "-lockfile=readonly"]);
  await verify();
}

// Preserve the original decimal for Terraform numbers JS would round.
// A distinct type keeps these values separate from strings in state.
class Decimal {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

function snapshot(text: string) {
  const state = JSON.parse(text, (_key: string, value: unknown, context?: { source: string }) =>
    typeof value === "number" && context && context.source !== String(value)
      ? new Decimal(context.source)
      : value,
  );
  // Terraform serializes check result maps as arrays in arbitrary order.
  // Preserve every check and object, including duplicates and failure details.
  const compare = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  for (const check of state.check_results ?? []) check.objects?.sort(compare);
  state.check_results?.sort(compare);
  return state;
}

// Terraform 1.17.3 refreshes an empty cloud destination in PersistState and
// assigns a new lineage at serial one. Only accept that transition once.
async function verify() {
  const raw = read("before.tfstate");
  let before;
  try {
    before = snapshot(raw);
  } catch {
    throw new Error("Invalid bootstrap backup. Keep writers fenced.");
  }
  if (backendType() !== "cloud") throw new Error("Expected an active cloud backend.");
  const env = before.outputs.bindings.value;
  const workspace = before.outputs.workspace_ids.value["platform-bootstrap"];
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if (
    env.APP_ORIGIN !== JSON.parse(read("seeded")).APP_ORIGIN ||
    !/^ws-[\w-]+$/.test(workspace) ||
    !uuid.test(before.lineage) ||
    !Number.isSafeInteger(before.serial)
  )
    throw new Error("Unexpected bootstrap backup.");
  const after = capture(["state", "pull"]);
  const response = await request(
    env.APP_ORIGIN + "/api/v2/workspaces/" + workspace + "/state-versions",
    ownerToken(env),
  );
  if (!response.ok) throw new Error("Unable to verify bootstrap history.");
  const { meta, data } = (await response.json()) as {
    meta: { pagination: { "total-count": number } };
    data: { id: string; attributes: Record<string, unknown> }[];
  };
  const head = data[0]?.attributes;
  if (
    meta.pagination["total-count"] !== 1 ||
    data.length !== 1 ||
    !/^sv-[\w-]+$/.test(data[0].id) ||
    head.status !== "finalized" ||
    head["marker-pending"] !== false ||
    typeof head.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(head.sha256) ||
    head.serial !== 1 ||
    head.lineage !== after.lineage ||
    !uuid.test(after.lineage) ||
    after.lineage === before.lineage ||
    !isDeepStrictEqual({ ...before, serial: 1, lineage: after.lineage }, after)
  )
    throw new Error(
      "Expected the first committed copy of the protected backup. Keep writers fenced.",
    );
  const receipt = {
    workspace,
    local: { lineage: before.lineage, serial: before.serial, sha256: hash(raw) },
    cloud: {
      lineage: after.lineage,
      serial: after.serial,
      sha256: head.sha256,
      version: data[0].id,
    },
  };
  if (!existsSync(privatePath("migration.json"))) save("migration.json", JSON.stringify(receipt));
  else if (!isDeepStrictEqual(receipt, JSON.parse(read("migration.json"))))
    throw new Error("State identity changed since cutover. Keep writers fenced.");
  console.log(
    "Verified initial cloud state and saved both identities in the private migration receipt.",
  );
}

if (step === "init") init();
else {
  const stat = lstatSync(vault);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Expected a private operator directory.");
  if (
    existsSync(privatePath("revoked")) &&
    !["org-owner", "cutover", "verify", "gateway"].includes(step)
  )
    throw new Error("Day-zero access has ended.");
  if (["infra", "seed", "deploy", "domain"].includes(step) && existsSync(join(root, "org.tf")))
    throw new Error("Organization configuration is already active.");
  switch (step) {
    case "infra":
      apply();
      break;
    case "seed":
      await seed(bindings());
      break;
    case "deploy":
      deployInitial(bindings());
      break;
    case "domain":
      read("worker.json");
      apply("domain.tf");
      break;
    case "org-owner":
    case "org": {
      if (!existsSync(join(root, "domain.tf")))
        throw new Error("Configure the Worker domain first.");
      const env = bindings();
      if (env.APP_ORIGIN !== JSON.parse(read("seeded")).APP_ORIGIN)
        throw new Error("Unexpected bootstrap host.");
      if (step === "org-owner") {
        apply("org.tf", await revokeAsOwner(env));
        break;
      }
      const expiry = Number(JSON.parse(read("worker.json")).BOOTSTRAP_TOKEN_EXPIRES_AT);
      if (!Number.isSafeInteger(expiry) || expiry <= Date.now() / 1000 + 300)
        throw new Error(
          "Less than five minutes of bootstrap access left. Use org-owner to recover.",
        );
      const token = read("boot");
      apply("org.tf", token);
      await revoke(token);
      break;
    }
    case "revoke":
      await revoke(read("boot"));
      break;
    case "cutover":
      await cutover(bindings());
      break;
    case "verify":
      await verify();
      break;
    case "gateway": {
      const path = privatePath("gateway.json");
      writeFileSync(path, JSON.stringify(capture(["output", "-json", "gateway_manifest"])));
      cf("oidc-gateway", deploy, { ...bindings(), TERROIR_GATEWAY_MANIFEST: path });
      break;
    }
    default:
      throw new Error("Unknown bootstrap command.");
  }
}

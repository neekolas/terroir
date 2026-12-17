// The generated repository is a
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
import { deployment } from "../../apps/oidc-gateway/build.ts";
import { commands, lifecycle, type Evidence } from "./lifecycle.ts";
import {
  drained,
  emptyWorkspace,
  gateway,
  Halt,
  probe,
  request,
  workers,
  type Bindings,
} from "./probes.ts";

import type { BootstrapOptions, CliStatus } from "../../apps/cli/src/cli-types.ts";
import { runtimeRoot, installRuntime } from "../release/package-runtime.ts";
import { releaseIdentity, authorizeRelease } from "./runtime.ts";
import {
  templateHashes,
  installedRelease,
  refreshTemplate,
  replaceFile,
  platformArchive,
} from "./refresh.ts";
import { upgrade } from "./upgrade.ts";

export async function bootstrap(options: BootstrapOptions): Promise<CliStatus> {
  const { step, target, fingerprint } = options;
  process.umask(0o077);
  const identity = releaseIdentity();
  const stdio = ["inherit", 2, 2] as ["inherit", number, number];
  const report = (message: string) => {
    if (!options.json) console.error(message);
  };
  const repo = runtimeRoot();
  const template = join(repo, "infra/bootstrap");
  const root = resolve(target);
  const vault = root + ".private";
  const privatePath = (name: string) => join(vault, name);
  const has = (name: string) => existsSync(privatePath(name));
  const installed = (name: string) => existsSync(join(root, name));
  const read = (name: string) => readFileSync(privatePath(name), "utf8");
  const save = (name: string, value: string) =>
    writeFileSync(privatePath(name), value, { mode: 0o600, flag: "wx" });
  const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
  const publicId = (seed: string) => hash(publicKeyForSeed(seed));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, CHECKPOINT_DISABLE: "1" };
  const local = { ...base, HOME: vault };
  const cloud = () => {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!token) throw new Halt("Set CLOUDFLARE_API_TOKEN for this operation.");
    return { ...base, CLOUDFLARE_API_TOKEN: token };
  };

  function checkPrivate(path: string, kind: "directory" | "file") {
    const stat = lstatSync(path);
    const expected = kind === "directory" ? stat.isDirectory() : stat.isFile();
    if (!expected || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Halt("Expected a private operator " + kind + " at " + path);
  }

  const credentials = ".terraform.d/credentials.tfrc.json";
  function prepareLogin() {
    // With checkpoint disabled, Terraform 1.17.3 writes a temporary file
    // here on login without creating the parent directory first.
    const directory = privatePath(".terraform.d");
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    checkPrivate(directory, "directory");
    if (has(credentials)) checkPrivate(privatePath(credentials), "file");
  }

  function init() {
    if (existsSync(root) || existsSync(vault))
      throw new Halt("Choose a new path for the repository and its private sibling.");
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(vault, { mode: 0o700 });
    prepareLogin();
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
    save("release.json", JSON.stringify({ ...identity, files: templateHashes(template) }));
    return publicId(seed);
  }

  function terraform(args: string[], env: NodeJS.ProcessEnv = local) {
    execFileSync("terraform", args, { cwd: root, env, stdio });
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
      throw new Halt(
        "Unable to read Terraform " + args[0] + ". Check the backend and operator session.",
      );
    try {
      return args[0] === "state" ? snapshot(result.stdout) : JSON.parse(result.stdout);
    } catch {
      throw new Halt("Invalid JSON from Terraform.");
    }
  }

  const tunables = [
    "MAX_BODY_BYTES",
    "RUN_RETENTION_DAYS",
    "MAX_APPLY_MINUTES",
    "APPROVAL_TIMEOUT_DAYS",
    "REQUIRE_APPROVAL_COMMENT",
  ];

  function seededTunables() {
    const seeded: Bindings = JSON.parse(read("seeded"));
    return JSON.stringify(Object.fromEntries(tunables.map((key) => [key, seeded[key]])));
  }

  function apply(file?: string, token?: string) {
    const operator = cloud();
    if (file && has(file)) {
      if (existsSync(join(root, file))) throw new Halt("Refusing to overwrite " + file);
      renameSync(privatePath(file), join(root, file));
    }
    terraform(["init", "-lockfile=readonly"]);
    terraform(["apply"], {
      ...operator,
      HOME: vault,
      ...(file ? { TF_VAR_seeded_tunables: seededTunables() } : {}),
      ...(token ? { TF_VAR_management_token: token } : {}),
    });
  }

  function bindings(): Bindings {
    const values = capture(["output", "-json", "bindings"]);
    // Never forward arbitrary environment variables from state to a build.
    const env: Bindings = {};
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
      ...tunables,
    ]) {
      if (typeof values[key] !== "string" || !values[key]) throw new Halt("Missing binding " + key);
      env[key] = values[key];
    }
    if (
      !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(env.APP_ORIGIN) ||
      !/^[\w-]+$/.test(env.ORG_NAME)
    )
      throw new Halt("Invalid installation identity.");
    return env;
  }

  function checkedBindings(managed = false) {
    const env = bindings();
    const seeded = JSON.parse(read("seeded"));
    for (const key of Object.keys(env)) {
      if (managed && tunables.includes(key)) continue;
      if (seeded[key] !== env[key])
        throw new Halt("Unexpected change to installation binding " + key);
    }
    return env;
  }

  async function seed(env: Bindings) {
    const value = read("pq-seed");
    if (fingerprint !== publicId(value))
      throw new Halt("Supply the escrowed key's public SHA-256 fingerprint.");
    const {
      CLOUDFLARE_ACCOUNT_ID: account,
      SECRETS_STORE_ID: store,
      PQ_KEK_SECRET_NAME: name,
    } = env;
    if (![account, store].every((id) => /^[0-9a-f-]{32,36}$/.test(id)))
      throw new Halt("Unexpected account or store ID.");
    // Outputs can exist after partial applies. Require convergence before
    // the first write to a store whose values cannot be read back.
    const operator = cloud();
    const plan = spawnSync("terraform", ["plan", "-input=false", "-detailed-exitcode"], {
      env: { ...operator, HOME: vault },
      cwd: root,
      stdio,
    });
    if (plan.status !== 0)
      throw new Halt("Resolve the infrastructure plan with infra before seeding.");
    await workers(env, operator.CLOUDFLARE_API_TOKEN, "absent");
    save("seed.pending", JSON.stringify(env));
    // cf accepts this body as an argument. Send directly over HTTPS instead
    // to avoid disclosing the seed to the process list or command history.
    const response = await request(
      "https://api.cloudflare.com/client/v4/accounts/" +
        account +
        "/secrets_store/stores/" +
        store +
        "/secrets",
      operator.CLOUDFLARE_API_TOKEN,
      [{ name, scopes: ["workers"], value }],
    );
    if (!response.ok || !((await response.json()) as { success: boolean }).success)
      throw new Halt(
        "Seed creation failed. Inspect store metadata before retrying. HTTP " + response.status,
      );
    renameSync(privatePath("seed.pending"), privatePath("seeded"));
  }

  function cf(app: string, args: string[], env: Bindings) {
    installRuntime();
    execFileSync(join(repo, "node_modules/.bin/cf"), args, {
      cwd: join(repo, "apps", app),
      env: { ...cloud(), ...env, TERROIR_RUNNER_IMAGE: identity.runnerImage },
      stdio,
    });
  }

  const deploy = ["deploy", "--mode", "production", "--no-provision"];

  let webBuilt = false;
  function buildWeb() {
    if (webBuilt) return;
    installRuntime();
    execFileSync("pnpm", ["--filter", "@terroir-infra/web", "--fail-if-no-match", "build"], {
      cwd: repo,
      env: base,
      stdio,
    });
    webBuilt = true;
  }

  function migrate(env: Bindings) {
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
  }

  function deployControl(env: Bindings, initial = false) {
    cf(
      "control-plane",
      [
        ...deploy,
        ...(initial ? ["--secrets-file", privatePath("worker.pending.json")] : []),
        "--containers-rollout",
        "gradual",
        "--durable-objects-code-update-mode",
        "deferred",
      ],
      env,
    );
  }

  async function deployInitial(env: Bindings) {
    const operator = cloud();
    buildWeb();
    await workers(env, operator.CLOUDFLARE_API_TOKEN, "absent");
    migrate(env);
    const boot = "tfc_boot_" + randomBytes(32).toString("base64url");
    save(
      "worker.pending.json",
      JSON.stringify({
        SIGNED_URL_HMAC_SECRET: randomBytes(32).toString("base64"),
        BOOTSTRAP_TOKEN_HASH: hash(boot),
        BOOTSTRAP_TOKEN_EXPIRES_AT: String(Math.floor(Date.now() / 1000) + 7200),
      }),
    );
    save("boot", boot);
    cf("oidc-gateway", deploy, env);
    deployControl(env, true);
    await workers(env, operator.CLOUDFLARE_API_TOKEN, "unrouted");
    renameSync(privatePath("worker.pending.json"), privatePath("worker.json"));
  }

  async function revoke({ APP_ORIGIN }: Bindings, token: string) {
    const response = await request(APP_ORIGIN + "/api/v1/admin/bootstrap/revoke", token, {});
    if (response.status !== 204)
      throw new Halt(
        "Revocation not confirmed. Inspect the grant and recover with an owner login. HTTP " +
          response.status,
      );
    if (!has("revoked")) save("revoked", "true");
    if (has("boot")) unlinkSync(privatePath("boot"));
  }

  function ownerToken(env: Bindings): string {
    const hostname = new URL(env.APP_ORIGIN).hostname;
    const stored = () => JSON.parse(read(credentials)).credentials?.[hostname]?.token;
    let auth = has(credentials) && stored();
    if (!auth) {
      terraform(["login", hostname]);
      checkPrivate(privatePath(credentials), "file");
      auth = stored();
    }
    if (typeof auth !== "string" || !auth.startsWith("tfc_u_"))
      throw new Halt("Missing owner login for this host.");
    return auth;
  }

  function backendType(): Evidence["backend"] {
    if (!installed(".terraform/terraform.tfstate")) return "uninitialized";
    const value = JSON.parse(readFileSync(join(root, ".terraform", "terraform.tfstate"), "utf8"))
      .backend?.type;
    return value === "cloud" || value === "local" ? value : "unknown";
  }

  async function cutover(env: Bindings) {
    const raw = readFileSync(join(root, "terraform.tfstate"), "utf8");
    if (hash(raw) !== read("org.sha256"))
      throw new Halt("Local state changed after the organization apply. Keep writers fenced.");
    const workspace = capture(["output", "-json", "bootstrap_workspace_id"]);
    if (typeof workspace !== "string" || !/^ws-[a-zA-Z0-9_-]+$/.test(workspace))
      throw new Halt("Complete the organization apply before migrating.");
    const hostname = new URL(env.APP_ORIGIN).hostname;
    await probe(env);
    const auth = ownerToken(env);
    await emptyWorkspace(env, auth, workspace);
    // Repeat even if an earlier acknowledgement or the local receipt was lost.
    await revoke(env, auth);
    if (hash(readFileSync(join(root, "terraform.tfstate"))) !== hash(raw))
      throw new Halt("Local state changed during preflight. Keep writers fenced.");
    save("before.tfstate", raw);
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
      throw new Halt("Invalid bootstrap backup. Keep writers fenced.");
    }
    if (backendType() !== "cloud") throw new Halt("Expected an active cloud backend.");
    const env = before.outputs.bindings.value;
    const workspace = before.outputs.bootstrap_workspace_id.value;
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if (
      env.APP_ORIGIN !== JSON.parse(read("seeded")).APP_ORIGIN ||
      !/^ws-[\w-]+$/.test(workspace) ||
      !uuid.test(before.lineage) ||
      !Number.isSafeInteger(before.serial)
    )
      throw new Halt("Unexpected bootstrap backup.");
    const auth = ownerToken(env);
    const after = capture(["state", "pull"]);
    const response = await request(
      env.APP_ORIGIN + "/api/v2/workspaces/" + workspace + "/state-versions",
      auth,
    );
    if (!response.ok) throw new Halt("Unable to verify bootstrap history.");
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
      hash(raw) !== read("org.sha256") ||
      !isDeepStrictEqual({ ...before, serial: 1, lineage: after.lineage }, after)
    )
      throw new Halt(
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
    if (!has("migration.json")) save("migration.json", JSON.stringify(receipt));
    else if (!isDeepStrictEqual(receipt, JSON.parse(read("migration.json"))))
      throw new Halt("State identity changed since cutover. Keep writers fenced.");
    console.error(
      "Verified initial cloud state and saved both identities in the private migration receipt.",
    );
  }

  type Resource = {
    module?: string;
    type: string;
    name: string;
    instances: { attributes: Record<string, string> }[];
  };
  function observe() {
    checkPrivate(vault, "directory");
    const source = installed("backend.tf") ? readFileSync(join(root, "backend.tf"), "utf8") : "";
    const backend = backendType();
    const state =
      backend !== "cloud" && installed("terraform.tfstate")
        ? JSON.parse(readFileSync(join(root, "terraform.tfstate"), "utf8"))
        : {};
    if (
      backend !== "cloud" &&
      ["org.tf", "domain.tf"].some((file) => installed(file) === has(file))
    )
      throw new Halt(
        "Reconcile missing or duplicate domain and organization files before continuing.",
      );
    const resources: Resource[] = state.resources ?? [];
    const env = state.outputs?.bindings?.value;
    const domain = resources.find(
      (r) => r.type === "cloudflare_workers_custom_domain" && r.name === "platform",
    )?.instances[0]?.attributes;
    const workspace = resources.find(
      (r) => !r.module && r.type === "tfe_workspace" && r.name === "bootstrap",
    )?.instances[0]?.attributes.id;
    const secrets = has("boot") && has("worker.json") ? JSON.parse(read("worker.json")) : {};
    const expiry = Number(secrets.BOOTSTRAP_TOKEN_EXPIRES_AT);
    const phase = lifecycle({
      config:
        source === readFileSync(join(template, "backend.tf"), "utf8")
          ? "local"
          : /\bcloud\s*\{/.test(source)
            ? "cloud"
            : "unknown",
      backend,
      archived: has("backend.tf"),
      backup: has("before.tfstate"),
      migrated: has("migration.json"),
      bindings: !!env,
      seeding: has("seed.pending"),
      seeded: has("seeded"),
      deploying: has("worker.pending.json") || (has("boot") && !has("worker.json")),
      deployed: has("worker.json"),
      domain:
        !!domain &&
        installed("domain.tf") &&
        domain.service === env?.WORKER_NAME &&
        "https://" + domain.hostname === env?.APP_ORIGIN,
      organization: installed("org.tf") || !!workspace,
      applied: has("org.sha256"),
      revoked: has("revoked"),
      usableBoot:
        Number.isSafeInteger(expiry) &&
        expiry > Date.now() / 1000 + 300 &&
        secrets.BOOTSTRAP_TOKEN_HASH === hash(read("boot")),
    });
    const next = commands(phase);
    return {
      phase,
      workspace,
      next,
      summary:
        phase +
        (next.length
          ? ". Available commands include " + next.join(", ")
          : ". Stop and reconcile before continuing."),
    };
  }

  async function verifiedInstallation(auth: string) {
    const env = checkedBindings(true);
    const receipt = JSON.parse(read("migration.json"));
    const localDigest = read("org.sha256");
    const workspace = capture(["output", "-json", "bootstrap_workspace_id"]);
    if (
      !/^[a-f0-9]{64}$/.test(localDigest) ||
      localDigest !== receipt.local.sha256 ||
      (has("before.tfstate") && hash(read("before.tfstate")) !== localDigest) ||
      workspace !== receipt.workspace ||
      !/^ws-[\w-]+$/.test(workspace) ||
      receipt.cloud.serial !== 1 ||
      !/^sv-[\w-]+$/.test(receipt.cloud.version)
    )
      throw new Halt("Inspect the migration receipt before deploying.");
    const versions = [
      "/state-versions/" + receipt.cloud.version,
      "/workspaces/" + workspace + "/current-state-version",
    ];
    for (const [index, path] of versions.entries()) {
      const response = await request(env.APP_ORIGIN + "/api/v2" + path, auth);
      const state =
        response.ok &&
        (
          await response.json<{
            data: {
              id: string;
              attributes: Record<string, unknown>;
              relationships: { workspace: { data: { id: string } } };
            };
          }>()
        ).data;
      if (
        !state ||
        state.attributes.status !== "finalized" ||
        state.relationships.workspace.data.id !== workspace ||
        state.attributes["marker-pending"] !== false ||
        state.attributes.lineage !== receipt.cloud.lineage ||
        (index === 0 &&
          (state.id !== receipt.cloud.version ||
            state.attributes.serial !== 1 ||
            state.attributes.sha256 !== receipt.cloud.sha256))
      )
        throw new Halt(
          "Check the migration receipt, current cloud head and recovery marker before deploying.",
        );
    }
    return env;
  }

  async function deployGateway(env: Bindings, auth: string, revision: number, expected?: string) {
    const path = privatePath("gateway.json");
    replaceFile(path, JSON.stringify(capture(["output", "-json", "gateway_manifest"])));
    const { digest } = deployment(path);
    if (expected && expected !== digest)
      throw new Halt("Committed grant manifest changed. Inspect bootstrap state.");
    await gateway(env, auth);
    await drained(env, auth, revision);
    cf("oidc-gateway", deploy, { ...env, TERROIR_GATEWAY_MANIFEST: path });
    await gateway(env, auth, digest);
    return digest;
  }

  async function release() {
    const auth = ownerToken(JSON.parse(read("seeded")));
    const env = await verifiedInstallation(auth);
    const operator = cloud();
    const revision = await drained(env, auth);
    const current = await request(env.APP_ORIGIN + "/api/v1/admin/upgrade", auth);
    const state = current.ok && (await current.json<{ upgrade: unknown; running: string }>());
    if (!state || state.upgrade !== null || state.running !== identity.version)
      throw new Halt("Manual maintenance requires the installed release with no active upgrade.");

    await workers(env, operator.CLOUDFLARE_API_TOKEN, "attached");
    if (step === "gateway") {
      const digest = await deployGateway(env, auth, revision);
      report("Verified deployed gateway SHA-256 " + digest);
    } else {
      buildWeb();
      await drained(env, auth, revision);
      migrate(env);
      await drained(env, auth, revision);
      deployControl(env);
    }
    await workers(env, operator.CLOUDFLARE_API_TOKEN, "attached");
    await probe(env);
    await drained(env, auth, revision);
    console.error("Check the rollout and bindings before ending maintenance.");
  }

  function localStatus(message?: string): CliStatus {
    const { phase, next } = observe();
    const command =
      phase === "attached" && step === "probe"
        ? "org"
        : phase.startsWith("managed")
          ? undefined
          : next[0];
    const path = "'" + target.replaceAll("'", "'\\''") + "'";
    const seed =
      phase === "prepared" || phase === "provisioned" ? publicId(read("pq-seed")) : undefined;
    return {
      phase,
      desired: installedRelease(root).version,
      running: null,
      message,
      fingerprint: seed,
      blockers: next.length ? [] : ["Inspect the installation and reconcile before retrying."],
      nextCommand: command
        ? "npx @terroir-infra/cli@" +
          identity.version +
          " " +
          command +
          " " +
          path +
          (command === "seed" ? " " + seed : "")
        : null,
    };
  }

  async function managedOperation(): Promise<CliStatus> {
    const seeded: Bindings = JSON.parse(read("seeded"));
    if (
      step === "status" &&
      (!has(credentials) ||
        !JSON.parse(read(credentials)).credentials?.[new URL(seeded.APP_ORIGIN).hostname]?.token)
    )
      return localStatus("Sign in as the owner to check the running release.");
    const auth = ownerToken(seeded);
    const workspaceId = JSON.parse(read("migration.json")).workspace;
    const pin = privatePath("core-deployment.json");
    const result = await upgrade({
      ...options,
      statusOnly: step === "status",
      version: identity.version,
      releaseDigest: identity.digest,
      workspaceId,
      vault,
      origin: seeded.APP_ORIGIN,
      request: async (path, init) => {
        const url = new URL(path, seeded.APP_ORIGIN);
        if (
          url.origin !== seeded.APP_ORIGIN ||
          url.protocol !== "https:" ||
          !url.pathname.startsWith("/api/")
        )
          throw new Halt("Unexpected upgrade API path.");
        const headers = new Headers(init?.headers);
        headers.set("Authorization", "Bearer " + auth);
        headers.set("Connection", "close");
        return fetch(url, { ...init, redirect: "manual", headers });
      },
      report,
      async prepare(beforeCore) {
        const changes = refreshTemplate(root, template, false);
        platformArchive(root);
        const env = await verifiedInstallation(auth);
        await workers(env, cloud().CLOUDFLARE_API_TOKEN, "attached");
        if (beforeCore) {
          if (
            spawnSync("docker", ["version"], { env: base, stdio: "ignore", timeout: 15000 })
              .status !== 0
          )
            throw new Halt("Start Docker and check docker version before deploying the runner.");
          if (options.dryRun) {
            if (
              spawnSync("pnpm", ["--version"], { env: base, stdio: "ignore", timeout: 15000 })
                .status !== 0
            )
              throw new Halt("Install pnpm 10.33.4 before deploying.");
          } else {
            buildWeb();
            if (
              identity.runnerImage &&
              spawnSync("docker", ["pull", "--platform", "linux/amd64", identity.runnerImage], {
                env: base,
                stdio,
              }).status !== 0
            )
              throw new Halt("Check Docker and public access to the signed release runner image.");
          }
        }
        return changes;
      },
      async refresh() {
        refreshTemplate(root, template, true);
      },
      async archive() {
        if (refreshTemplate(root, template, false).length)
          throw new Halt("Restore the pinned bootstrap template before resuming.");
        return platformArchive(root);
      },
      async deployCore(offline = false) {
        const operator = cloud();
        buildWeb();
        let env: Bindings;
        if (offline) {
          const saved = JSON.parse(readFileSync(pin, "utf8"));
          if (
            saved.releaseDigest !== identity.digest ||
            saved.workspaceId !== workspaceId ||
            saved.env.APP_ORIGIN !== seeded.APP_ORIGIN
          )
            throw new Halt("No matching offline deployment receipt.");
          env = saved.env;
        } else {
          env = await verifiedInstallation(auth);
          replaceFile(pin, JSON.stringify({ workspaceId, releaseDigest: identity.digest, env }));
        }
        await workers(env, operator.CLOUDFLARE_API_TOKEN, "attached");
        const revision = offline ? undefined : await drained(env, auth);
        migrate(env);
        if (!offline) await drained(env, auth, revision);
        deployControl(env);
        await workers(env, operator.CLOUDFLARE_API_TOKEN, "attached");
        await probe(env);
      },
      async deployGateway(expected) {
        const env = await verifiedInstallation(auth);
        const revision = await drained(env, auth);
        const digest = await deployGateway(env, auth, revision, expected);
        await workers(env, cloud().CLOUDFLARE_API_TOKEN, "attached");
        return digest;
      },
    });
    if (
      step === "upgrade" &&
      !options.dryRun &&
      result.phase === "online" &&
      result.running === identity.version &&
      !result.blockers.length
    )
      replaceFile(
        privatePath("release.json"),
        JSON.stringify({ ...installedRelease(root), ...identity }),
      );
    return result;
  }

  if (step !== "init") checkPrivate(vault, "directory");
  authorizeRelease(root, step, identity);
  if (step === "init") {
    init();
    return localStatus("Escrow the private pq-seed offline and fill in installation.auto.tfvars.");
  }
  const { phase, workspace, next, summary } = observe();
  const managed = phase === "managed" || phase === "managed without backup";
  if (managed && (step === "status" || step === "upgrade")) return managedOperation();
  if (step === "status") return localStatus(summary);
  if (!next.includes(step)) {
    if (step === "org" && phase === "recovery")
      throw new Halt("Use org-owner to recover after inspecting the local apply.");
    if (step === "cutover" && (managed || ["verifying", "inspect migration"].includes(phase)))
      throw new Halt("Migration already started. Inspect both heads before resuming.");
    throw new Halt("Command unavailable. Local evidence indicates " + summary);
  }
  prepareLogin();
  switch (step) {
    case "infra":
      if (phase === "provisioned")
        await workers(bindings(), cloud().CLOUDFLARE_API_TOKEN, "absent");
      apply();
      break;
    case "seed":
      await seed(bindings());
      break;
    case "deploy":
      await deployInitial(checkedBindings());
      break;
    case "domain": {
      const env = checkedBindings();
      await workers(env, cloud().CLOUDFLARE_API_TOKEN, "unrouted");
      apply("domain.tf");
      checkedBindings();
      await workers(env, cloud().CLOUDFLARE_API_TOKEN, "attached");
      await probe(env);
      break;
    }
    case "probe":
      await probe(checkedBindings(managed));
      console.error("Verified discovery, ping, invalid bearer denial and Access redirects.");
      break;
    case "org-owner":
    case "org": {
      const env = checkedBindings();
      cloud();
      await probe(env);
      const owner = step === "org-owner";
      const token = owner ? ownerToken(env) : read("boot");
      await emptyWorkspace(env, token, workspace);
      if (owner) await revoke(env, token);
      apply("org.tf", token);
      checkedBindings();
      save("org.sha256", hash(readFileSync(join(root, "terraform.tfstate"))));
      if (!owner) await revoke(env, token);
      break;
    }
    case "revoke": {
      const env = checkedBindings();
      await revoke(env, ownerToken(env));
      break;
    }
    case "cutover":
      await cutover(checkedBindings());
      break;
    case "verify":
      await verify();
      break;
    case "gateway":
    case "release":
      await release();
      break;
    default:
      throw new Halt("Unknown bootstrap command.");
  }
  return localStatus(observe().summary);
}

// Keep the source checkout usable during development.
if (import.meta.main) {
  const [step, target, fingerprint] = process.argv.slice(2);
  if (!target) throw new Halt("Use the terroir CLI for usage and examples.");
  try {
    const result = await bootstrap({
      step,
      target,
      fingerprint,
      json: false,
      dryRun: false,
      resume: false,
    });
    console.log(result);
    if (result.blockers.length) process.exitCode = 3;
  } catch (error) {
    console.error(
      error instanceof Halt
        ? error.message
        : "Step failed. Inspect the last operation and run status.",
    );
    process.exitCode = 1;
  }
}

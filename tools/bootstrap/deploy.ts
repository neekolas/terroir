import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseManifest } from "../../apps/oidc-gateway/src/manifest.ts";
import { installRuntime, runtimeRoot } from "../release/package-runtime.ts";
import { gatewayConfig } from "./deploy-gateway-config.ts";
import { controlConfig } from "./deploy-config.ts";
import { copyRunner } from "./deploy-runner.ts";
import { isWorkersDev, workersHostname } from "./hostname.ts";
import { privateDirectory } from "./private-directory.ts";
import { Halt, request, workers, type Bindings } from "./probes.ts";
import { checkWorkerIdentity, cloudflare } from "./provision-api.ts";
import type { Release } from "./runtime.ts";
import { digest, ensure } from "./upgrade-api.ts";

const gateway = "oidc-gateway";
const control = "control-plane";
type Mode = "initial" | "core" | "gateway";
const cf = () => join(dirname(createRequire(import.meta.url).resolve("cf/package.json")), "bin/cf");

// Run this copy of cf without looking for a project copy or a
// cloudflare.config.ts above the staging directory.
export const cfEnvironment = (home: string, account: string) => ({
  PATH: process.env.PATH,
  HOME: home,
  CI: "true",
  CF_DELEGATION: "1",
  CLOUDFLARE_COMPLIANCE_REGION: "public",
  CLOUDFLARE_ACCOUNT_ID: account,
});

// Supply no Cloudflare or vault credentials to build tools. The checkout
// path builds its own bundles. Published releases contain these already.
function bundles(root: string, mode: Mode) {
  installRuntime();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (mode !== "gateway")
    execFileSync("pnpm", ["--filter", "@terroir-infra/web", "--fail-if-no-match", "build"], {
      cwd: root,
      env,
      stdio: "ignore",
    });
  for (const app of [gateway, control]) {
    if ((app === control && mode === "gateway") || (app === gateway && mode === "core")) continue;
    const cwd = join(root, "apps", app);
    execFileSync(process.execPath, [cf(), "build", "--mode", "test"], {
      cwd,
      env: { ...env, TERROIR_GATEWAY_TEMPLATE: "1" },
      stdio: "ignore",
    });
  }
}

function write(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), { flag: "wx" });
}

// Build Output v1 uses a container name on the DO export and stores the
// container definition separately. Keep raw deployment credentials out of it.
export function stageWorker(
  directory: string,
  root: string,
  mode: Mode,
  env: Bindings,
  release: Release,
  image?: string,
  input?: unknown,
) {
  const app = mode === "gateway" ? gateway : control;
  const cwd = join(directory, app);
  const output = join(cwd, ".cloudflare/output/v1");
  const worker = join(output, "workers/default");
  const destination = join(worker, "bundle/index.js");
  const bundle = join(
    root,
    "apps",
    app,
    release.runnerImage ? "dist/index.js" : ".cloudflare/output/v1/workers/default/bundle/index.js",
  );
  mkdirSync(dirname(destination), { recursive: true });
  write(join(output, "config.json"), {
    settings: { accountId: env.CLOUDFLARE_ACCOUNT_ID },
    buildContext: { mode: "production", isPreview: false },
  });
  const manifest = { type: "partial", mainModule: "index.js", modules: {} };
  if (app === gateway) {
    const grants = parseManifest(input ?? { version: 1, grants: [] });
    const config = { manifest: grants, digest: digest(JSON.stringify(grants)) };
    const template = readFileSync(bundle, "utf8").split("__TERROIR_GATEWAY_TEMPLATE__");
    ensure(template.length === 2, "Missing gateway template in release.");
    writeFileSync(destination, template.join(JSON.stringify(config)), { flag: "wx" });
    write(join(worker, "worker.config.json"), {
      ...gatewayConfig(env, release.version, false, config).worker,
      manifest,
    });
  } else {
    ensure(image, "Missing managed runner image.");
    const workersDev = isWorkersDev(env.APP_ORIGIN);
    if (workersDev)
      ensure(
        env.APP_ORIGIN ===
          "https://" +
            workersHostname(env.WORKER_NAME, new URL(env.APP_ORIGIN).hostname.split(".")[1]),
        "The workers.dev hostname does not match the control plane.",
      );
    const { containers, worker: spec } = controlConfig(
      env,
      release.version,
      false,
      image,
      mode === "core" && workersDev,
    );
    const [runner] = containers;
    write(join(output, "containers", runner.name, "container.config.json"), runner);
    write(join(worker, "worker.config.json"), {
      ...spec,
      exports: { ...spec.exports, RunnerDO: { ...spec.exports.RunnerDO, container: runner.name } },
      manifest,
    });
    cpSync(bundle, destination);
    cpSync(join(root, "apps/web/dist/client"), join(worker, "assets"), { recursive: true });
  }
  return cwd;
}

// A matching name is insufficient to resume a partially deployed pair.
// Both Workers carry the same nonsecret installation ID.
async function check(env: Bindings, token: string, initial: boolean) {
  for (const name of [env.WORKER_NAME, env.GATEWAY_NAME]) {
    const base =
      "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID + "/workers/";
    const info = await request(base + "workers/" + name, token);
    const metadata = await info.json<{
      success: boolean;
      errors?: unknown[];
      result?: {
        name: string;
        subdomain?: { enabled: boolean; previews_enabled: boolean };
        references?: { domains: unknown[] };
      };
    }>();
    if (initial && info.status === 404 && metadata.success === false && metadata.errors?.length)
      continue;
    const resource = metadata.result;
    ensure(
      info.ok &&
        metadata.success &&
        resource?.name === name &&
        resource.subdomain?.enabled ===
          (!initial && name === env.WORKER_NAME && isWorkersDev(env.APP_ORIGIN)) &&
        resource.subdomain?.previews_enabled === false &&
        (!initial || resource.references?.domains?.length === 0),
      "Check existing Worker names, routes and preview settings before deploying.",
    );
    await checkWorkerIdentity(
      cloudflare(token),
      "/accounts/" + env.CLOUDFLARE_ACCOUNT_ID + "/workers/scripts/" + name,
      env.TERROIR_INSTALL_ID,
    );
  }
}

export async function deploy(
  env: Bindings,
  token: string,
  release: Release,
  mode: Mode,
  manifest?: unknown,
): Promise<void> {
  ensure(
    /^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID) &&
      /^[a-f0-9-]{36}$/.test(env.D1_DATABASE_ID) &&
      env.TERROIR_INSTALL_ID &&
      /^[a-f0-9]{64}$/.test(env.TERROIR_KEY_FINGERPRINT) &&
      [env.WORKER_NAME, env.GATEWAY_NAME].every((s) => s && /^[a-z0-9-]+$/.test(s)),
    "Check the installation ID, encryption fingerprint, account and Worker names.",
  );
  if (mode === "gateway") ensure(manifest, "Missing approved gateway manifest.");
  const root = runtimeRoot();
  const dir = privateDirectory("terroir-deploy-");
  let step = "checking deployed Workers";
  try {
    await check(env, token, mode === "initial");
    if (mode !== "initial") await workers(env, token, "attached");
    if (!release.runnerImage) {
      step = "building source. Check pnpm, the pinned dependencies and the trusted checkout";
      bundles(root, mode);
    }
    let core: string | undefined, privateWorker: string | undefined;
    if (mode !== "gateway") {
      step = "copying the runner into the account registry";
      const image = await copyRunner(
        root,
        dir,
        env.CLOUDFLARE_ACCOUNT_ID,
        env.WORKER_NAME,
        token,
        release.runnerImage,
      );
      step = "preparing the control plane";
      core = stageWorker(dir, root, mode, env, release, image);
    }
    if (mode !== "core") {
      step = "preparing the private gateway";
      privateWorker = stageWorker(dir, root, "gateway", env, release, undefined, manifest);
    }
    function run(cwd: string, args: string[]) {
      execFileSync(process.execPath, [cf(), ...args], {
        cwd,
        stdio: "ignore",
        env: {
          ...cfEnvironment(dir, env.CLOUDFLARE_ACCOUNT_ID),
          CLOUDFLARE_API_TOKEN: token,
        },
      });
    }
    const args = ["deploy", "--mode", "production", "--prebuilt", "--no-provision"];
    if (core) {
      step = "applying database migrations";
      cpSync(join(root, "apps", control, "migrations"), join(core, "migrations"), {
        recursive: true,
      });
      run(core, ["d1", "migrations", "apply", env.D1_DATABASE_ID, "--dir", "./migrations"]);
    }
    if (privateWorker) {
      step = "deploying the private gateway";
      run(privateWorker, args);
    }
    if (core) {
      step = "deploying the control plane and runner";
      run(core, [
        ...args,
        "--containers-rollout",
        "gradual",
        "--durable-objects-code-update-mode",
        "deferred",
      ]);
    }
    step = "checking deployed routes";
    await workers(env, token, mode === "initial" ? "unrouted" : "attached");
  } catch (error) {
    if (error instanceof Halt) throw error;
    throw new Halt("Deployment stopped while " + step + ". Inspect the account and resume.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

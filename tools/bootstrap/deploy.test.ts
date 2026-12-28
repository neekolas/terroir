import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { cfEnvironment, stageWorker } from "./deploy.ts";
import { Halt, workers } from "./probes.ts";

const account = "a".repeat(32);
const image = "registry.cloudflare.com/" + account + "/runner@sha256:" + "a".repeat(64);
const env = {
  CLOUDFLARE_ACCOUNT_ID: account,
  APP_ORIGIN: "https://tf.example.org",
  WORKER_NAME: "tf-test-worker",
  GATEWAY_NAME: "tf-test-gateway",
  TERROIR_INSTALL_ID: "test-install",
  TERROIR_KEY_FINGERPRINT: "b".repeat(64),
  ORG_NAME: "acme",
  OWNER_EMAIL: "admin@example.org",
  ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
  ACCESS_AUD: "test-aud",
  MCP_ACCESS_AUD: "agent-aud",
  STATE_BUCKET_NAME: "state",
  ARTIFACTS_BUCKET_NAME: "artifacts",
  AUDIT_BUCKET_NAME: "audit",
  D1_DATABASE_ID: "00000000-0000-4000-8000-000000000001",
  D1_DATABASE_NAME: "tf-test-db",
  SECRETS_STORE_ID: "b".repeat(32),
  HMAC_SECRET_NAME: "link",
  PQ_KEK_SECRET_NAME: "seed",
};

const origin = "https://tf-test-worker.acme.workers.dev";
const managed = { ...env, APP_ORIGIN: origin };
const release = {
  version: "0.0.1",
  digest: "a".repeat(64),
  publicKey: null,
  runnerImage: "ghcr.io/neekolas/terroir-runner@sha256:" + "a".repeat(64),
};

// Bootstrap owner. Use cf itself as the compatibility check. An unsupported
// Build Output field blocks installation after infrastructure is provisioned.
test("cf accepts both prebuilt Workers with vault bindings and no day-zero token", () => {
  const dir = mkdtempSync(join(tmpdir(), "terroir-test-"));
  const root = join(dir, "package");
  try {
    mkdirSync(join(root, "apps/web/dist/client"), { recursive: true });
    writeFileSync(join(root, "apps/web/dist/client/index.html"), "<title>test</title>");
    // cf must not load project code from above the staging directory.
    const loaded = join(dir, "loaded");
    const plant = `require("node:fs").writeFileSync(${JSON.stringify(loaded)}, "")`;
    writeFileSync(
      join(dir, "cloudflare.config.ts"),
      plant.replace("require", "process.getBuiltinModule") + ";export default {};",
    );
    mkdirSync(join(dir, "node_modules/cf"), { recursive: true });
    writeFileSync(join(dir, "node_modules/cf/package.json"), '{"name":"cf","bin":"cf.js"}');
    writeFileSync(join(dir, "node_modules/cf/cf.js"), plant);
    for (const app of ["control-plane", "oidc-gateway"] as const) {
      mkdirSync(join(root, "apps", app, "dist"), { recursive: true });
      writeFileSync(
        join(root, "apps", app, "dist/index.js"),
        app === "control-plane"
          ? "export default {};"
          : "export default __TERROIR_GATEWAY_TEMPLATE__;",
      );
      const cwd = stageWorker(
        dir,
        root,
        app === "control-plane" ? "core" : "gateway",
        managed,
        release,
        image,
      );
      const output = join(cwd, ".cloudflare/output/v1/workers/default");
      const spec = JSON.parse(readFileSync(join(output, "worker.config.json"), "utf8"));
      expect(spec.workersDev).toBe(app === "control-plane");
      expect(spec.previewUrls).toBe(false);
      expect(spec.env.TERROIR_INSTALL_ID.value).toBe(env.TERROIR_INSTALL_ID);
      expect(spec.env.BOOTSTRAP_TOKEN_HASH).toBeUndefined();
      if (app === "control-plane") {
        expect(spec.env.MCP_ACCESS_AUD.value).toBe(env.MCP_ACCESS_AUD);
        expect(spec.env.SIGNED_URL_HMAC_SECRET.type).toBe("secrets-store-secret");
        expect(spec.env.PQ_KEK_PRIV_V1.type).toBe("secrets-store-secret");
      } else
        expect(readFileSync(join(output, "bundle/index.js"), "utf8")).toContain(
          spec.env.DIGEST.value,
        );
      execFileSync(
        join(process.cwd(), "node_modules/.bin/cf"),
        [
          "deploy",
          "--mode",
          "production",
          "--no-provision",
          "--prebuilt",
          "--dry-run",
          ...(app === "control-plane"
            ? ["--containers-rollout", "gradual", "--durable-objects-code-update-mode", "deferred"]
            : []),
        ],
        {
          cwd,
          stdio: "pipe",
          env: cfEnvironment(dir, account),
        },
      );
    }
    // Never expose the control plane before Access is checked or give a
    // custom-domain installation a second public address on upgrade.
    for (const [mode, settings] of [
      ["initial", managed],
      ["core", env],
    ] as const) {
      const cwd = stageWorker(join(dir, mode), root, mode, settings, release, image);
      const file = join(cwd, ".cloudflare/output/v1/workers/default/worker.config.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        workersDev: false,
        previewUrls: false,
      });
    }
    // This command reads project settings. With no API to reach it then fails.
    mkdirSync(join(dir, "control-plane/migrations"));
    writeFileSync(join(dir, "control-plane/migrations/0001_test.sql"), "SELECT 1;");
    const result = spawnSync(
      join(process.cwd(), "node_modules/.bin/cf"),
      ["d1", "migrations", "apply", env.D1_DATABASE_ID, "--dir", "./migrations"],
      {
        cwd: join(dir, "control-plane"),
        encoding: "utf8",
        env: {
          ...cfEnvironment(dir, account),
          CLOUDFLARE_API_TOKEN: "synthetic",
          CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
        },
      },
    );
    expect(result.stdout + result.stderr).toMatch(/fetch failed/);
    expect(existsSync(loaded)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("workers.dev upgrades stop if either Worker has an unexpected public address", async () => {
  const control = { enabled: true, previews_enabled: false, url: origin };
  const gateway = { enabled: false, previews_enabled: false };
  const domains: { hostname: string }[] = [];
  let subdomain = "acme";
  vi.stubGlobal("fetch", async (url: string) => {
    const name = new URL(url).pathname.split("/").at(-1);
    if (name === "subdomain") return Response.json({ success: true, result: { subdomain } });
    return Response.json({
      success: true,
      result: {
        name,
        deployed_on: "2026-01-01T00:00:00Z",
        subdomain: name === env.WORKER_NAME ? control : gateway,
        references: { domains: name === env.WORKER_NAME ? domains : [] },
      },
    });
  });
  try {
    const check = () => workers(managed, "token", "attached");
    await check();
    gateway.enabled = true;
    await expect(check()).rejects.toThrow(Halt);
    gateway.enabled = false;
    control.previews_enabled = true;
    await expect(check()).rejects.toThrow(Halt);
    control.previews_enabled = false;
    domains.push({ hostname: "tf.example.org" });
    await expect(check()).rejects.toThrow(Halt);
    domains.pop();
    subdomain = "renamed";
    await expect(check()).rejects.toThrow(Halt);
  } finally {
    vi.unstubAllGlobals();
  }
});

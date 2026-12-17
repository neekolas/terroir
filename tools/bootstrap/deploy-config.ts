import { bindings, defineContainer, exports, triggers } from "cf/config";
import { audiences, type Manifest } from "../../apps/oidc-gateway/src/manifest.ts";

// The source builds and published CLI use the same typed binding declarations.
// Only public settings and references belong in the Build Output tree.
type Settings = Record<string, string | undefined>;

export function controlConfig(env: Settings, version: string, local: boolean, reference?: string) {
  function value(key: string, fallback?: string) {
    const text = env[key] || (local ? fallback : undefined);
    if (!text) throw Error("Missing deployment setting " + key);
    return text;
  }
  function integer(key: string, fallback: number, max: number) {
    const text = env[key] ?? String(fallback);
    if (!/^[1-9]\d*$/.test(text) || Number(text) > max)
      throw Error("Invalid deployment setting " + key);
    return bindings.text(text);
  }
  const comments = env.REQUIRE_APPROVAL_COMMENT ?? "false";
  if (!["true", "false"].includes(comments)) throw Error("Invalid approval comment policy");
  const name = value("WORKER_NAME", "terroir-local");
  const origin = value("APP_ORIGIN", "https://127.0.0.1:21003");
  if (
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    local !== ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)
  )
    throw Error("Invalid application origin for this mode");
  const state = value("STATE_BUCKET_NAME", "terroir-local-state");
  const workflow = name + "-run";
  const image = env.TERROIR_RUNNER_IMAGE;
  if (image && !/^ghcr\.io\/neekolas\/terroir-runner@sha256:[0-9a-f]{64}$/.test(image))
    throw Error("Invalid release runner digest");
  const runner = defineContainer({
    name: name + "-runner",
    schedulingPolicy: "durable-object",
    images: {
      runner: reference
        ? { reference }
        : image
          ? {
              dockerfile: "../../containers/tf-runner/Release.Dockerfile",
              buildVars: { RUNNER_IMAGE: image },
            }
          : { dockerfile: "../../containers/tf-runner/Dockerfile", buildContext: "../.." },
    },
  });
  const actor = (exportName: string) => bindings.durableObject({ worker: name, exportName });
  const secret = (key: string) =>
    local ? bindings.text(value(key, "local-build-only")) : bindings.secret();
  return {
    containers: local ? [] : [runner],
    worker: {
      name,
      compatibilityDate: "2026-12-16",
      workersDev: false,
      previewUrls: false,
      triggers: [triggers.scheduled({ schedule: "* * * * *" })],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: true,
      },
      exports: {
        ProjectDO: exports.durableObject({ storage: "sqlite" }),
        WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
        RunDO: exports.durableObject({ storage: "sqlite" }),
        VariableSetDO: exports.durableObject({ storage: "sqlite" }),
        RunnerDO: exports.durableObject({
          storage: "sqlite",
          ...(local ? {} : { container: runner }),
        }),
        OrgHubDO: exports.durableObject({ storage: "sqlite" }),
        AuditSinkDO: exports.durableObject({ storage: "sqlite" }),
        RunWorkflow: exports.workflow({ name: workflow }),
        GatewayAuthority: exports.worker(),
      },
      env: {
        ASSETS: bindings.assets(),
        TERROIR_VERSION: bindings.text(version),
        DB: bindings.d1({
          name: value("D1_DATABASE_NAME", "terroir-local-db"),
          id: value("D1_DATABASE_ID", "00000000-0000-4000-8000-000000000001"),
        }),
        STATE_BUCKET_NAME: bindings.text(state),
        STATE_BUCKET: bindings.r2({ name: state }),
        ARTIFACTS_BUCKET: bindings.r2({
          name: value("ARTIFACTS_BUCKET_NAME", "terroir-local-artifacts"),
        }),
        AUDIT_BUCKET: bindings.r2({ name: value("AUDIT_BUCKET_NAME", "terroir-local-audit") }),
        ...(local
          ? {
              LOCAL_R2_EMULATION: bindings.text("1"),
              LOCAL_RUNNER_ORIGIN: bindings.text(
                value("LOCAL_RUNNER_ORIGIN", "http://127.0.0.1:21005"),
              ),
              LOCAL_RUNNER_SECRET: secret("LOCAL_RUNNER_SECRET"),
              GITHUB_OIDC_JWKS_URL: bindings.text(
                value("GITHUB_OIDC_JWKS_URL", "http://127.0.0.1:21002/github"),
              ),
              PQ_KEK_PRIV_V1: secret("PQ_KEK_PRIV_V1"),
            }
          : {
              OIDC_GATEWAY: bindings.worker({ worker: value("GATEWAY_NAME") }),
              PQ_KEK_PRIV_V1: bindings.secretsStoreSecret({
                storeId: value("SECRETS_STORE_ID"),
                secretName: value("PQ_KEK_SECRET_NAME"),
              }),
            }),
        ...(env.TERROIR_INSTALL_ID
          ? {
              TERROIR_INSTALL_ID: bindings.text(value("TERROIR_INSTALL_ID")),
              TERROIR_KEY_FINGERPRINT: bindings.text(value("TERROIR_KEY_FINGERPRINT")),
              SIGNED_URL_HMAC_SECRET: local
                ? secret("SIGNED_URL_HMAC_SECRET")
                : bindings.secretsStoreSecret({
                    storeId: value("SECRETS_STORE_ID"),
                    secretName: value("HMAC_SECRET_NAME"),
                  }),
            }
          : {
              SIGNED_URL_HMAC_SECRET: secret("SIGNED_URL_HMAC_SECRET"),
              BOOTSTRAP_TOKEN_HASH: secret("BOOTSTRAP_TOKEN_HASH"),
              BOOTSTRAP_TOKEN_EXPIRES_AT: secret("BOOTSTRAP_TOKEN_EXPIRES_AT"),
            }),
        APP_ORIGIN: bindings.text(origin),
        ORG_NAME: bindings.text(value("ORG_NAME", "terroir")),
        OWNER_EMAIL: bindings.text(value("OWNER_EMAIL", "owner@localhost.test")),
        ACCESS_TEAM_DOMAIN: bindings.text(value("ACCESS_TEAM_DOMAIN", "http://127.0.0.1:21002")),
        ACCESS_AUD: bindings.text(value("ACCESS_AUD", "terroir-local")),
        MAX_BODY_BYTES: integer("MAX_BODY_BYTES", 95 * 1024 * 1024, Number.MAX_SAFE_INTEGER),
        RUN_RETENTION_DAYS: integer("RUN_RETENTION_DAYS", 30, 36500),
        MAX_APPLY_MINUTES: integer("MAX_APPLY_MINUTES", 120, 1440),
        APPROVAL_TIMEOUT_DAYS: integer("APPROVAL_TIMEOUT_DAYS", 7, 30),
        REQUIRE_APPROVAL_COMMENT: bindings.text(comments),
        WORKSPACES: actor("WorkspaceDO"),
        PROJECTS: actor("ProjectDO"),
        RUNS: actor("RunDO"),
        VARIABLE_SETS: actor("VariableSetDO"),
        RUNNERS: actor("RunnerDO"),
        ORG_HUB: actor("OrgHubDO"),
        AUDIT: actor("AuditSinkDO"),
        RUN_WORKFLOW: bindings.workflow({
          worker: name,
          name: workflow,
          exportName: "RunWorkflow",
        }),
      },
    },
  } as const;
}

export function gatewayConfig(
  env: Settings,
  version: string,
  local: boolean,
  { manifest, digest }: { manifest: Manifest; digest: string },
) {
  const name = env.GATEWAY_NAME;
  const worker = env.WORKER_NAME;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!name && !local) throw new Error("Set GATEWAY_NAME explicitly");
  if (manifest.grants.length && (!worker || !account || !/^[a-f0-9]{32}$/.test(account))) {
    throw new Error("A configured gateway requires WORKER_NAME and CLOUDFLARE_ACCOUNT_ID");
  }
  const tokens = Object.fromEntries(
    audiences(manifest).map((audience, i) => [
      "TOKEN_" + i,
      bindings.oidcToken({ audience, alg: "RS256" }),
    ]),
  );
  return {
    accountId: account,
    worker: {
      name: name || "terroir-local-gateway",
      compatibilityDate: "2026-12-16",
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true, traces: { enabled: true }, redactQueryString: true },
      env: {
        ...tokens,
        ...(env.TERROIR_INSTALL_ID
          ? { TERROIR_INSTALL_ID: bindings.text(env.TERROIR_INSTALL_ID) }
          : {}),
        ...(worker && manifest.grants.length
          ? { AUTHORITY: bindings.worker({ worker, exportName: "GatewayAuthority" }) }
          : {}),
        ISSUER: bindings.text(account ? "https://oidc.cloudflare.com/accounts/" + account : ""),
        TERROIR_VERSION: bindings.text(version),
        DIGEST: bindings.text(digest),
      },
    },
  } as const;
}

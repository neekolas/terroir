import { version } from "../../tools/release/runtime-version.ts";
import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw Error("Deployments must use an Access-protected custom domain");
  const local = ["development", "test"].includes(mode ?? "production");
  function value(key: string, fallback?: string) {
    const text = process.env[key] || (local ? fallback : undefined);
    if (!text) throw Error("Missing deployment setting " + key);
    return text;
  }
  function integer(key: string, fallback: number, max: number) {
    const text = process.env[key] ?? String(fallback);
    if (!/^[1-9]\d*$/.test(text) || Number(text) > max)
      throw Error("Invalid deployment setting " + key);
    return bindings.text(text);
  }
  const comments = process.env.REQUIRE_APPROVAL_COMMENT ?? "false";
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
  const image = process.env.TERROIR_RUNNER_IMAGE;
  if (image && !/^ghcr\.io\/neekolas\/terroir-runner@sha256:[0-9a-f]{64}$/.test(image))
    throw Error("Invalid release runner digest");
  const runner = defineContainer({
    name: name + "-runner",
    schedulingPolicy: "durable-object",
    images: {
      runner: image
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
      entrypoint,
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
        SIGNED_URL_HMAC_SECRET: secret("SIGNED_URL_HMAC_SECRET"),
        BOOTSTRAP_TOKEN_HASH: secret("BOOTSTRAP_TOKEN_HASH"),
        BOOTSTRAP_TOKEN_EXPIRES_AT: secret("BOOTSTRAP_TOKEN_EXPIRES_AT"),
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
  };
});

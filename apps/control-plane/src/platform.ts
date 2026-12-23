import type { Context, Hono } from "hono";
import type { WorkspaceDO } from "./state";
import type { ProjectDO } from "./directory";
import type { RunDO, RunWorkflow } from "./runs";
import type { VariableSetDO } from "./variables";
import type { RunnerDO } from "./runner";
import type { OrgHubDO, AuditSinkDO } from "./events";
import type { AgentWebhooksDO } from "./webhooks/actor";

export type Permission = import("@terroir-infra/rbac").Capability;
export interface Principal {
  id: string;
  name: string;
  email?: string;
  kind: "user" | "team" | "organization" | "ci" | "boot" | "management" | "executor" | "agent";
  owner: boolean;
  orgRole?: "owner" | "admin" | "member";
  tokenId?: string;
  workspaceId?: string;
  scope?: string;
  manageTokens?: boolean;
  // What an agent calls itself. It can claim any name, so never decide by it.
  agent?: string;
}
export interface Env {
  ASSETS?: Fetcher;
  TERROIR_VERSION: string;
  TERROIR_INSTALL_ID?: string;
  TERROIR_KEY_FINGERPRINT?: string;
  DB: D1Database;
  STATE_BUCKET_NAME: string;
  LOCAL_R2_EMULATION?: "1";
  LOCAL_RUNNER_ORIGIN?: string;
  LOCAL_RUNNER_SECRET?: string;
  GITHUB_OIDC_JWKS_URL?: string;
  BOOTSTRAP_TOKEN_EXPIRES_AT?: string;
  RUN_RETENTION_DAYS?: string;
  MAX_BODY_BYTES?: string;
  MAX_APPLY_MINUTES?: string;
  APPROVAL_TIMEOUT_DAYS?: string;
  REQUIRE_APPROVAL_COMMENT?: string;
  OIDC_GATEWAY?: import("./gateway").GatewayService;
  STATE_BUCKET: R2Bucket;
  ARTIFACTS_BUCKET: R2Bucket;
  AUDIT_BUCKET: R2Bucket;
  PQ_KEK_PRIV_V1: { get(): Promise<string> } | string;
  SIGNED_URL_HMAC_SECRET: { get(): Promise<string> } | string;
  APP_ORIGIN: string;
  ORG_NAME: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  // The Access application for /mcp. Agents cannot connect without it.
  MCP_ACCESS_AUD?: string;
  OWNER_EMAIL: string;
  BOOTSTRAP_TOKEN_HASH?: string;
  WORKSPACES: DurableObjectNamespace<WorkspaceDO>;
  PROJECTS: DurableObjectNamespace<ProjectDO>;
  RUNS: DurableObjectNamespace<RunDO>;
  VARIABLE_SETS: DurableObjectNamespace<VariableSetDO>;
  RUNNERS: DurableObjectNamespace<RunnerDO>;
  ORG_HUB: DurableObjectNamespace<OrgHubDO>;
  AUDIT: DurableObjectNamespace<AuditSinkDO>;
  AGENT_WEBHOOKS: DurableObjectNamespace<AgentWebhooksDO>;
  TOKEN_LIMIT: RateLimit;
  RUN_LIMIT: RateLimit;
  MCP_LIMIT: RateLimit;
  RUN_WORKFLOW: Workflow<Parameters<RunWorkflow["run"]>[0]["payload"]>;
}
export type AppEnv = {
  Bindings: Env;
  Variables: {
    principal: Principal;
    db: D1DatabaseSession;
    requiredPermission?: Permission;
    // The new value of a setting, for the audit log. Never a secret.
    change?: string;
  };
};
export type App = Hono<AppEnv>;
export type Ctx = Context<AppEnv>;
export type Row = Record<string, unknown>;

export function requestLimit(env: Pick<Env, "MAX_BODY_BYTES">) {
  const maximum = Number(env.MAX_BODY_BYTES ?? 95 * 1024 * 1024);
  if (!Number.isSafeInteger(maximum) || maximum <= 0) throw Error("Invalid request limit");
  return maximum;
}

export function id(prefix: string) {
  // The stock provider validates a 16-character base58 suffix. Reject
  // the last 24 byte values so every character has the same probability.
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let suffix = "";
  while (suffix.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      if (b < 232) suffix += alphabet[b % 58];
      if (suffix.length === 16) break;
    }
  }
  return prefix + "-" + suffix;
}
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public title?: string,
  ) {
    super(message);
  }
}
export function fail(status: number, message: string, title?: string): never {
  throw new ApiError(status, message, title);
}
export { json } from "@terroir-infra/tfe-protocol";
export function workspace(env: Env, wsId: string) {
  return env.WORKSPACES.getByName("workspace:" + wsId);
}
export function run(env: Env, runId: string) {
  return env.RUNS.getByName("run:" + runId);
}

export async function linkSigningSecret(env: Env) {
  const secret = env.SIGNED_URL_HMAC_SECRET;
  const value = typeof secret === "string" ? secret : await secret.get();
  if (!value || value.length < 32) throw Error("Missing signing key");
  return value;
}

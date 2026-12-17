import { WorkerEntrypoint } from "cloudflare:workers";
import { exchange } from "./exchange";
import { audiences, type Grant, type Manifest, type Phase, type Provider } from "./manifest";
import type { Authority, GatewayService, Issuance } from "./protocol";

declare const __GATEWAY__: { manifest: Manifest; digest: string };
const { manifest, digest } = __GATEWAY__;
const configuredAudiences = audiences(manifest);
interface Env {
  AUTHORITY?: Authority;
  ISSUER: string;
  DIGEST: string;
  TERROIR_VERSION: string;
  [name: `TOKEN_${number}`]: OidcTokenBinding;
}
function resolve(grant: Grant, provider: Provider, runId: string, env: Env) {
  const index = configuredAudiences.indexOf(grant.audience);
  return exchange(grant, provider, runId, env.ISSUER, env[`TOKEN_${index}`]);
}

export default class Gateway extends WorkerEntrypoint<Env> implements GatewayService {
  // The upload API requires a registered event handler even for private RPC.
  // HTTP must never exercise a grant.
  override async fetch() {
    return new Response(null, { status: 404 });
  }
  async describe() {
    if (this.env.DIGEST !== digest) throw new Error("Gateway configuration mismatch");
    return {
      version: this.env.TERROIR_VERSION,
      issuer: this.env.ISSUER || null,
      digest,
      grants: manifest.grants,
    };
  }

  // Activation only tests trust. No session leaves the gateway.
  async probe(workspaceId: string, phase: Phase, expectedDigest: string) {
    const grant = manifest.grants.find((g) => g.workspaceId === workspaceId && g.phase === phase);
    if (!grant || this.env.DIGEST !== digest || expectedDigest !== digest) return false;
    try {
      if (grant.aws) await resolve(grant, "aws", "terroir-probe", this.env);
      if (grant.gcp) await resolve(grant, "gcp", "terroir-probe", this.env);
      return true;
    } catch {
      return false;
    }
  }

  async mintRunCredentials(input: Issuance) {
    const grant = manifest.grants.find(
      (g) => g.workspaceId === input.workspaceId && g.phase === input.phase,
    );
    if (
      !grant ||
      this.env.DIGEST !== digest ||
      !(input.provider === "aws" || input.provider === "gcp") ||
      !grant[input.provider]
    )
      return null;
    if (!(await this.env.AUTHORITY?.authorize(input, digest, grant.projectId))) return null;
    try {
      const result = await resolve(grant, input.provider, input.runId, this.env);
      if (!(await this.env.AUTHORITY?.authorize(input, digest, grant.projectId, result.expiresAt)))
        return null;
      return result;
    } catch {
      throw new Error("Cloud credential exchange failed");
    }
  }
}

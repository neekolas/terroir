import type { Grant, Phase, Provider } from "./manifest";

export interface Issuance {
  provider: Provider;
  runId: string;
  workspaceId: string;
  phase: Phase;
  receiptId: string;
  token: string;
  epoch: string;
}
export interface Description {
  version: string;
  digest: string;
  issuer: string | null;
  grants: Grant[];
}

export type Credential =
  | {
      provider: "aws";
      expiresAt: number;
      value: { AccessKeyId: string; SecretAccessKey: string; Token: string; Expiration: string };
    }
  | {
      provider: "gcp";
      expiresAt: number;
      value: { access_token: string; serviceAccount: string; token_type: "Bearer" };
    };

export interface GatewayService {
  describe(): Promise<Description>;
  probe(workspaceId: string, phase: Phase, digest: string): Promise<boolean>;
  mintRunCredentials(input: Issuance): Promise<Credential | null>;
}
export interface Authority {
  authorize(
    input: Issuance,
    digest: string,
    projectId: string,
    expiresAt?: number,
  ): Promise<boolean>;
}

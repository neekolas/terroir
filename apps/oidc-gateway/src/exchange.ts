import type { Grant, Provider } from "./manifest";
import type { Credential } from "./protocol";

const scope = "https://www.googleapis.com/auth/cloud-platform";
const sts = "urn:ietf:params:oauth:";

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Cloud credential exchange failed");
}

async function post(url: string, body: URLSearchParams | string, bearer?: string) {
  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type":
        typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
      ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
    },
    body,
  });
  requireValid(response.status === 200 && response.body);
  // Responses include credentials. Bound the read and never propagate an
  // upstream error body through RPC, logs or the runner.
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      requireValid(size <= 65536);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

function expiration(value: unknown, lifetime: number) {
  requireValid(
    typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value),
  );
  const expiresAt = Date.parse(value);
  const ttl = expiresAt - Date.now();
  requireValid(ttl > 30000 && ttl <= lifetime * 1000 + 60000);
  return expiresAt;
}

function credential(value: unknown, ...sensitive: string[]): string {
  requireValid(typeof value === "string" && /^[!-~]+$/.test(value));
  requireValid(!sensitive.some((secret) => value.includes(secret)));
  return value;
}

async function aws(roleArn: string, jwt: string, runId: string): Promise<Credential> {
  // The idempotent path uses a 64-digit digest. Keep all its bits in CloudTrail.
  const session = /^run-[a-f0-9]{64}$/.test(runId) ? runId.slice(4) : runId;
  requireValid(/^[\w-]{2,64}$/.test(session));
  const xml = await post(
    "https://sts.amazonaws.com/",
    new URLSearchParams({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      DurationSeconds: "900",
      RoleArn: roleArn,
      RoleSessionName: session,
      WebIdentityToken: jwt,
    }),
  );
  // AWS Query responses use unqualified, unescaped credential elements.
  const block = /<Credentials>([\s\S]*?)<\/Credentials>/.exec(xml)?.[1];
  requireValid(block);
  const field = (name: string) => {
    return credential(new RegExp("<" + name + ">([^<]+)</" + name + ">").exec(block)?.[1], jwt);
  };
  const Expiration = field("Expiration");
  return {
    provider: "aws",
    expiresAt: expiration(Expiration, 900),
    value: {
      AccessKeyId: field("AccessKeyId"),
      SecretAccessKey: field("SecretAccessKey"),
      Token: field("SessionToken"),
      Expiration,
    },
  };
}

async function gcp(target: NonNullable<Grant["gcp"]>, jwt: string): Promise<Credential> {
  const federation = JSON.parse(
    await post(
      "https://sts.googleapis.com/v1/token",
      JSON.stringify({
        grantType: sts + "grant-type:token-exchange",
        audience: "//iam.googleapis.com/" + target.provider,
        requestedTokenType: sts + "token-type:access_token",
        subjectTokenType: sts + "token-type:jwt",
        subjectToken: jwt,
        scope,
      }),
    ),
  );
  requireValid(federation.token_type === "Bearer");
  const bearer = credential(federation.access_token, jwt);
  const iam = JSON.parse(
    await post(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
        target.serviceAccount +
        ":generateAccessToken",
      JSON.stringify({ scope: [scope], lifetime: "3600s" }),
      bearer,
    ),
  );
  return {
    provider: "gcp",
    expiresAt: expiration(iam.expireTime, 3600),
    value: {
      access_token: credential(iam.accessToken, jwt, bearer),
      token_type: "Bearer",
      serviceAccount: target.serviceAccount,
    },
  };
}

// This token comes directly from the managed binding. Check configuration
// drift here. The receiving STS is responsible for verifying the signature.
export async function exchange(
  grant: Grant,
  provider: Provider,
  runId: string,
  issuer: string,
  binding: OidcTokenBinding,
) {
  const jwt = await binding.getToken();
  const claims = JSON.parse(atob(jwt.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
  requireValid(
    claims.iss === issuer && claims.aud === grant.audience && claims.execution === "deployed",
  );
  if (provider === "aws" && grant.aws) return aws(grant.aws.roleArn, jwt, runId);
  if (provider === "gcp" && grant.gcp) return gcp(grant.gcp, jwt);
  throw new Error("No provider grant");
}

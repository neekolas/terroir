import { expect, it, vi } from "vitest";
import { exchange } from "./exchange";
import type { Grant } from "./manifest";

// Owner: gateway. A provider accepting Cloudflare's JWT must never give
// Terraform the federated bearer in place of the service-account token.
it("releases only the impersonated Google token and refuses IAM redirects", async () => {
  const issuer = "https://oidc.cloudflare.com/accounts/example";
  const serviceAccount = "deploy@example.iam.gserviceaccount.com";
  const grant: Grant = {
    phase: "apply",
    workspaceId: "ws-prod",
    projectId: "prj-Defau1tProject11",
    audience: "terroir:example:default:prod:apply",
    aws: null,
    gcp: {
      provider: "projects/123/locations/global/workloadIdentityPools/team/providers/oidc",
      serviceAccount,
    },
  };
  const claims = btoa(JSON.stringify({ iss: issuer, aud: grant.audience, execution: "deployed" }));
  const jwt = "test." + claims + ".signature";
  const binding = { getToken: async () => jwt };
  const expiry = new Date(Date.now() + 1800000);
  let redirect = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    if (url === "https://sts.googleapis.com/v1/token") {
      expect(await req.json()).toMatchObject({
        subjectToken: jwt,
        audience:
          "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/team/providers/oidc",
      });
      return Response.json({ token_type: "Bearer", access_token: "federated" });
    }
    expect(url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
        serviceAccount +
        ":generateAccessToken",
    );
    expect(req.headers.get("Authorization")).toBe("Bearer federated");
    if (redirect) return Response.redirect("https://blocked.invalid", 307);
    return Response.json({
      accessToken: "impersonated",
      expireTime: expiry.toISOString(),
      extra: jwt,
    });
  });
  try {
    const mint = () => exchange(grant, "gcp", "run-example", issuer, binding);
    expect(await mint()).toEqual({
      provider: "gcp",
      expiresAt: expiry.valueOf(),
      value: { access_token: "impersonated", token_type: "Bearer", serviceAccount },
    });
    redirect = true;
    await expect(mint()).rejects.toThrow("Cloud credential exchange failed");
  } finally {
    vi.unstubAllGlobals();
  }
});

// Owner: gateway. Every automatically queued run uses a SHA-256 idempotency key.
// STS caps the session name at 64 characters, including any prefix.
it("preserves the whole run digest in an AWS session", async () => {
  const iss = "https://oidc.cloudflare.com/accounts/example";
  const aud = "terroir:example:default:prod:plan";
  const jwt = "test." + btoa(JSON.stringify({ iss, aud, execution: "deployed" })) + ".signature";
  const aws = { roleArn: "arn:aws:iam::123456789012:role/deploy" };
  const digest = "0123456789abcdef".repeat(4);
  const expires = new Date(Date.now() + 900000).toISOString();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://sts.amazonaws.com/");
    const form = new URLSearchParams(await new Request(url, init).text());
    expect(form.get("RoleSessionName")).toBe(digest);
    expect(form.get("RoleArn")).toBe(aws.roleArn);
    return new Response(
      `<Credentials><AccessKeyId>test</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>temp</SessionToken><Expiration>${expires}</Expiration></Credentials>`,
    );
  });
  try {
    const result = await exchange(
      {
        phase: "plan",
        workspaceId: "ws-prod",
        projectId: "prj-project",
        audience: aud,
        aws,
        gcp: null,
      },
      "aws",
      "run-" + digest,
      iss,
      { getToken: async () => jwt },
    );
    expect(result).toMatchObject({ provider: "aws", value: { Token: "temp" } });
  } finally {
    vi.unstubAllGlobals();
  }
});

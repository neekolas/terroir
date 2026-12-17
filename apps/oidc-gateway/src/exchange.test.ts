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

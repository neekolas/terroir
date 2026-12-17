export type Phase = "plan" | "apply";
export type Provider = "aws" | "gcp";

export interface Grant {
  workspaceId: string;
  projectId: string;
  phase: Phase;
  audience: string;
  aws: { roleArn: string } | null;
  gcp: { provider: string; serviceAccount: string } | null;
}
export interface Manifest {
  version: 1;
  grants: Grant[];
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid gateway manifest");
}
function fields(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.keys(value).every((name) => names.includes(name)));
}
function valid(value: unknown, re: RegExp): asserts value is string {
  check(typeof value === "string" && re.test(value));
}

// Construct the canonical form in a fixed key order. Never let a value from
// this document select a host or a binding name.
export function parseManifest(input: unknown): Manifest {
  fields(input, ["version", "grants"]);
  check(input.version === 1 && Array.isArray(input.grants));
  const seen = new Set<string>();
  const grants: Grant[] = input.grants.map((row: unknown) => {
    fields(row, ["workspaceId", "projectId", "phase", "audience", "aws", "gcp"]);
    const { workspaceId, projectId, phase, audience, aws = null, gcp = null } = row;
    valid(workspaceId, /^ws-[a-zA-Z0-9_-]+$/);
    valid(projectId, /^prj-[a-zA-Z0-9_-]+$/);
    check(phase === "plan" || phase === "apply");
    valid(audience, /^terroir:[\w.-]+:[\w.-]+(?::[\w.-]+)?:(?:plan|apply)$/);
    check(audience.endsWith(":" + phase));
    // Both targets must accept a shared audience. AWS has the lower limit.
    if (audience.length > (aws ? 255 : 256))
      throw new Error(
        `OIDC audience too long for ${aws ? "AWS" : "Google Cloud"} in ${workspaceId} (${phase})`,
      );
    const key = workspaceId + ":" + phase;
    check(!seen.has(key) && (aws || gcp));
    seen.add(key);

    let amazon: Grant["aws"] = null;
    if (aws !== null) {
      fields(aws, ["roleArn"]);
      valid(aws.roleArn, /^arn:aws:iam::[0-9]{12}:role\/[\w+=,.@/-]+$/);
      amazon = { roleArn: aws.roleArn };
    }
    let google: Grant["gcp"] = null;
    if (gcp !== null) {
      fields(gcp, ["provider", "serviceAccount"]);
      valid(
        gcp.provider,
        /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/,
      );
      valid(gcp.serviceAccount, /^[a-z][a-z0-9-]+@[a-z][a-z0-9-]+\.iam\.gserviceaccount\.com$/);
      google = { provider: gcp.provider, serviceAccount: gcp.serviceAccount };
    }
    return { workspaceId, projectId, phase, audience, aws: amazon, gcp: google };
  });
  return { version: 1, grants };
}

export function audiences(manifest: Manifest) {
  return [...new Set(manifest.grants.map((g) => g.audience))];
}

import { createHash } from "node:crypto";

// The package reads these paths from a Git tree. The checkout CLI hashes the
// same inputs from disk so an uncommitted edit cannot keep the old identity.
export function runtimeInput(file: string) {
  return [
    /^(?:VERSION|package\.json|pnpm-workspace\.yaml|pnpm-lock\.yaml|tsconfig\.json|\.dockerignore)$/,
    /^tools\/(?:lane|local)\.ts$/,
    /^tools\/bootstrap\/deploy-(?:gateway-)?config\.ts$/,
    /^tools\/release\/runtime-version\.ts$/,
    /^infra\/bootstrap\/(?:[\w-]+\/)*(?:[\w-]+\.tf|\.terraform\.lock\.hcl|\.gitignore|\.terraformignore|installation\.auto\.tfvars\.example)$/,
    /^apps\/docs\/public\/(?:beret|mark)\.svg$/,
    /^apps\/control-plane\/migrations\/[\w-]+\.sql$/,
    /^apps\/(?:control-plane|oidc-gateway|web)\/(?:package\.json|tsconfig\.json|index\.html|vite\.config\.ts|cloudflare\.config\.ts|build\.ts)$/,
    /^packages\/[\w-]+\/package\.json$/,
    /^(?:apps\/(?:control-plane|oidc-gateway|web)|packages\/[\w-]+|containers\/tf-runner)\/src\/(?:[\w-]+\/)*[\w-]+\.(?:tsx?|css)$/,
    /^containers\/tf-runner\/(?:Dockerfile(?:\.dockerignore)?|Release\.Dockerfile|install\.sh)$/,
  ].some((pattern) => pattern.test(file));
}

// Hash a sorted list of paths and per-file digests, independent of the
// checkout location and filesystem traversal order.
export function fileDigest(files: Iterable<[string, Uint8Array]>) {
  const entries = Array.from(files, ([path, data]) =>
    JSON.stringify([path, createHash("sha256").update(data).digest("hex")]),
  );
  if (!entries.length) throw new Error("Missing release inputs.");
  return createHash("sha256").update(entries.sort().join("\n")).digest("hex");
}

export function moduleDigest(files: Iterable<[string, Uint8Array]>) {
  return fileDigest(
    Array.from(files).filter(([path]) => path.startsWith("infra/bootstrap/modules/")),
  );
}

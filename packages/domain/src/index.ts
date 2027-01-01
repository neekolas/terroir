export * from "./dispatch.ts";
export * from "./run.ts";
export * from "./release.ts";
export * from "./terraform.ts";
export * from "./plan.ts";

// Escrow runs before the service reserves the bootstrap workspace. Derive its
// provider-compatible ID from the random installation ID on both sides.
export function bootstrapWorkspaceId(installationId: string) {
  if (!/^[a-f0-9]{32}$/.test(installationId)) throw new Error("Invalid installation ID");
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = BigInt("0x" + installationId);
  let suffix = "";
  for (let i = 0; i < 16; i++) {
    suffix = alphabet[Number(value % 58n)] + suffix;
    value /= 58n;
  }
  return "ws-" + suffix;
}

import { openSecret, sealSecret } from "../artifacts";
import type { Env } from "../platform";
import type { ResolvedVariable } from "../variables";

type Secret = Pick<ResolvedVariable, "value" | "hcl">;

// A provider can copy a secret into a field that nobody marks as sensitive. It
// stays in the state after the variable is replaced or removed, where a later
// plan can print it. Keep the newest values that applies received, for masking only.
const limit = 1024 * 1024;

export async function rememberSecrets(
  env: Env,
  workspaceId: string,
  sealed: string | null,
  variables: ResolvedVariable[],
) {
  const context = "applied-secrets:" + workspaceId;
  const former: Secret[] = sealed ? JSON.parse(await openSecret(env, context, sealed)) : [];
  const merged = new Map<string, Secret>();
  let size = 0;
  for (const { value, hcl } of [...variables.filter((v) => v.sensitive), ...former]) {
    const secret = { value, hcl };
    const text = JSON.stringify(secret);
    if (!value || merged.has(text)) continue;
    size += new TextEncoder().encode(text).length + 1;
    if (size > limit) break;
    merged.set(text, secret);
  }
  const applied = merged.size
    ? await sealSecret(env, context, JSON.stringify([...merged.values()]))
    : undefined;
  return { former, applied };
}

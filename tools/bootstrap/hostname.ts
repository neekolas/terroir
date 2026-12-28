import { Halt } from "./errors.ts";
import type { Cloudflare } from "./provision-api.ts";

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isWorkersDev(value: string) {
  return value === "workers.dev" || value.endsWith(".workers.dev");
}

export function workersHostname(workerName: string, subdomain: string) {
  if (
    typeof workerName !== "string" ||
    typeof subdomain !== "string" ||
    !label.test(workerName) ||
    !label.test(subdomain)
  )
    throw new Halt("Invalid Worker name or workers.dev account subdomain.");
  return workerName + "." + subdomain + ".workers.dev";
}

// The account subdomain is shared with every Worker. Never create or rename it.
export async function accountSubdomain(api: Cloudflare, account: string) {
  if (!/^[a-f0-9]{32}$/.test(account))
    throw new Halt("Supply the Cloudflare account ID with --account.");
  const { result } = await api.call<{ subdomain: string }>(
    "/accounts/" + account + "/workers/subdomain",
  );
  if (typeof result?.subdomain !== "string" || !label.test(result.subdomain))
    throw new Halt("Configure the account's workers.dev subdomain in Workers & Pages and retry.");
  return result.subdomain;
}

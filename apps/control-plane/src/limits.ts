import { fail, type Ctx } from "./platform";

// Cloudflare counts these limits separately in each location and only
// approximately. They stop floods. They are not exact quotas.

// One IPv6 customer controls at least a /64, so count the network.
export function network(address: string) {
  if (!address.includes(":")) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros =
    tail === undefined ? [] : Array(Math.max(0, 8 - left.length - right.length)).fill("0");
  return [...left, ...zeros, ...right].slice(0, 4).join(":") + "::/64";
}

async function limit(c: Ctx, limiter: RateLimit, key: string) {
  // Installations in one account share a namespace, so keep their keys apart.
  const { success } = await limiter.limit({ key: c.env.APP_ORIGIN + " " + key });
  if (!success) fail(429, "Too many requests. Try again in a minute.");
}

// For the public token endpoints, which run before any sign-in.
export function limitAddress(c: Ctx) {
  return limit(c, c.env.TOKEN_LIMIT, network(c.req.header("CF-Connecting-IP") ?? "unknown"));
}

// Counts all agents of one person together.
export function limitAgents(c: Ctx, person: string) {
  return limit(c, c.env.MCP_LIMIT, person);
}

export function limitRuns(c: Ctx) {
  return limit(c, c.env.RUN_LIMIT, c.var.principal.id);
}

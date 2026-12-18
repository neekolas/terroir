import { fail, type Ctx, type Principal } from "./platform";

// Only authenticate() constructs request principals. The same user can have
// both an Access session and a bearer token with identical RBAC rights.
export function credentialType(p: Principal) {
  if (p.kind === "user" && !p.tokenId) {
    if (p.scope?.startsWith("access:")) return "cloudflare-access";
    fail(401, "Unrecognized session.");
  }
  if (p.kind === "management") return "bootstrap-run";
  if (p.kind === "user" || p.kind === "team" || p.kind === "organization") return "api-token";
  return p.kind;
}
export function dashboard(c: Ctx) {
  return credentialType(c.var.principal) === "cloudflare-access";
}
export function requireEditable(c: Ctx, managed: unknown) {
  if (managed && dashboard(c)) fail(403, "Managed by Terraform. Make changes in Terraform.");
}

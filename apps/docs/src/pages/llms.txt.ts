import { getCollection } from "astro:content";
import { sections } from "../navigation";
const versions = __DOC_VERSIONS__;

export async function GET({ site }: { site?: URL }) {
  const docs = new Map((await getCollection("docs")).map((entry) => [entry.id, entry.data]));
  docs.delete("404");
  docs.delete("index");
  const base = (site?.origin ?? "") + import.meta.env.BASE_URL.replace(/\/$/, "");
  const lines = [
    "# Terroir " + versions.RELEASE,
    "",
    "> Self-hosted Terraform on Cloudflare. Each link below opens a complete operator guide.",
    "",
    "Start with Install on Cloudflare, Platform repository and Deploy from GitHub Actions.",
    "Use @terroir-infra/cli@" + versions.RELEASE + " from npm. Run instructions --json first.",
    "Ask for the account, organization, owner, identity provider and private repository.",
    "Use status for existing projects. Never request secrets in chat or commit recovery keys.",
    "Cloudflare Zero Trust is required. Before init run check-login --account ID --json.",
    "If ambiguous, repeat with --idp ID. Require exit 0 and phase login-configured.",
    "Confirm the team, provider and owner sign-in test. Leave MFA settings unchanged.",
    "Use init --account ID --idp ID with the confirmed provider and a host-injected token.",
    "The default reads the account's existing workers.dev subdomain. No zone access is needed.",
    "For a custom domain, verify the zone and replace --account ID with --hostname HOST in init.",
    "Recommend MFA. Leave shared login changes to the administrator.",
    "Use plans/terroir for platform-bootstrap. Use one workflow and upload root per service.",
    "Use file recovery on durable encrypted storage with --recovery-dir ~/.terroir or a chosen vault.",
    "Keep the service in its own Cloudflare account. Prefer OIDC federation for AWS and Google Cloud.",
    "Prepare queue-only OIDC for protected merges to main. Leave owner approvals to the user.",
    "Use custom grants with runs read, state none and variables none for reviewers. Built-in read includes raw state.",
    "For an uncertain apply, inspect the original run before retrying. Keep other writers paused.",
  ];
  function page(id: string) {
    const entry = docs.get(id);
    if (!entry) throw Error("Missing manual page " + id);
    lines.push(`- [${entry.title}](${base}/${id}/): ${entry.description}`);
    docs.delete(id);
  }
  for (const { label, items } of sections) {
    lines.push("", "## " + label, "");
    for (const { slug } of items) page(slug);
  }
  lines.push("", "## Additional procedures", "");
  for (const id of [...docs.keys()].sort()) page(id);
  return new Response(lines.join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

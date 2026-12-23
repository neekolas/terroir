// The sidebar, section labels and page sequence share one index.
export const sections = [
  {
    label: "Get started",
    items: [
      { slug: "start/install", label: "Install on Cloudflare" },
      { slug: "start/local", label: "Try it locally" },
      { slug: "start/organization", label: "A small organization" },
      { slug: "start/agents", label: "Install with an agent" },
      { slug: "start/source", label: "Install from source" },
    ],
  },
  {
    label: "Workspaces",
    items: [
      { slug: "workspaces/provider", label: "Terraform resources" },
      { slug: "workspaces/access", label: "Projects and permissions" },
      { slug: "workspaces/variables", label: "Variables and outputs" },
      { slug: "workspaces/automation", label: "Drift and triggers" },
      { slug: "workspaces/agents", label: "AI agents (MCP)" },
    ],
  },
  {
    label: "Runs",
    items: [
      { slug: "runs/approvals", label: "Review a plan" },
      { slug: "runs/lifecycle", label: "Run lifecycle" },
      { slug: "runs/github", label: "GitHub Actions" },
      { slug: "runs/credentials", label: "Cloud credentials" },
    ],
  },
  {
    label: "Operations",
    items: [
      { slug: "operations/recovery", label: "Interrupted applies" },
      { slug: "operations/backup", label: "Backup and restore" },
      { slug: "operations/upgrade", label: "Upgrade Terroir" },
      { slug: "operations/troubleshooting", label: "Troubleshooting" },
      { slug: "operations/legacy", label: "Legacy installations" },
    ],
  },
  {
    label: "Reference",
    items: [
      { slug: "reference/cli", label: "Terroir CLI" },
      { slug: "reference/setup", label: "Access and vaults" },
      { slug: "reference/compatibility", label: "Compatibility" },
      { slug: "reference/trust", label: "Trust boundaries" },
      { slug: "reference/performance", label: "Performance" },
    ],
  },
];

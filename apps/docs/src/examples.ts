import readme from "../../../README.md?raw";
import organization from "../../../infra/bootstrap/org.tf?raw";
import workspaceDefaults from "../../../infra/bootstrap/workspaces.tf?raw";

// Fail the docs build if a section boundary disappears.
function excerpt(text: string, start: string, end: string) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing example between ${start} and ${end}`);
  return text.slice(from, to).trim();
}

export const demo = excerpt(readme, "terraform {", "\n```");
export const login = excerpt(readme, "(\n  demo_home=", "\n```");
export const installedOrg = excerpt(organization, "import {", 'resource "tfe_project"');
export const bootstrapRule = excerpt(workspaceDefaults, "bootstrap_github =", "\n\n").replace(
  /^  /gm,
  "",
);
export const collection = excerpt(organization, 'module "workspaces"', 'output "terroir_version"');

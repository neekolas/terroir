import { terraformRelease } from "../../../../packages/domain/src/terraform.ts";
import { MigrationError, type Inventory, type Team, type Workspace } from "./model.ts";

// JSON quotation handles quotes and backslashes. HCL quoted strings also
// recognize interpolation and template directives, even in directory names.
function literal(value: string) {
  return JSON.stringify(value).replace(/[$%](?=\{)/g, (ch) => ch + ch);
}

const names = {
  project: /^[\w -]{1,100}$/,
  workspace: /^[\w-]{1,90}$/,
  team: /^[\w .-]{1,256}$/,
};

function ordered<T extends Team>(kind: keyof typeof names, rows: T[]) {
  const ids = new Set<string>();
  const seen = new Set<string>();
  for (const { id, name } of rows) {
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || ids.has(id))
      throw new MigrationError(`Invalid or duplicate source ${kind} ID.`);
    if (typeof name !== "string" || !names[kind].test(name) || name.trim() !== name)
      throw new MigrationError(`Invalid ${kind} name for ${id}.`);
    const key = kind === "project" ? name.toLowerCase() : name;
    if (seen.has(key) || (kind !== "team" && name.toLowerCase() === "platform-bootstrap"))
      throw new MigrationError(`Duplicate or reserved ${kind} name for ${id}.`);
    ids.add(id);
    seen.add(key);
  }
  return rows.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function nameMap(rows: Team[]) {
  const width = rows.reduce((max, row) => Math.max(max, row.id.length), 0);
  return rows
    .map(({ id, name }) => `    ${literal(id).padEnd(width + 2)} = ${literal(name)}`)
    .join("\n");
}

function workspaceEntry(ws: Workspace, project: string | undefined) {
  if (!project) throw new MigrationError(`Missing project for ${ws.id}.`);
  if (!terraformRelease(ws.version) || (ws.mode !== "remote" && ws.mode !== "local"))
    throw new MigrationError(`Unsupported Terraform version or execution mode for ${ws.id}.`);
  const path = ws.directory;
  if (
    typeof path !== "string" ||
    path.length > 512 ||
    /^(?:\/|[A-Za-z]:)|[\\\p{Cc}\p{Cs}]/u.test(path) ||
    path.split("/").includes("..")
  )
    throw new MigrationError(`Invalid working directory for ${ws.id}.`);
  return `    ${literal(ws.id)} = {
      name              = ${literal(ws.name)}
      project_id        = ${project}
      terraform_version = ${literal(ws.version)}
      working_directory = ${literal(path)}
      execution_mode    = ${literal(ws.mode)}
    }`;
}

export function generate(inventory: Inventory, namespace: string): string {
  if (typeof namespace !== "string" || !/^[a-z][a-z0-9_]*$/.test(namespace))
    throw new MigrationError("Invalid migration namespace.");
  const projects = ordered("project", inventory.projects);
  const teams = ordered("team", inventory.teams).filter((t) => t.name.toLowerCase() !== "owners");
  const workspaces = ordered("workspace", inventory.workspaces);
  if (projects.filter((p) => p.isDefault).length > 1)
    throw new MigrationError("Multiple default projects in source organization.");

  const created = projects.filter((p) => !p.isDefault);
  const blocks = [
    "# Keep source IDs as keys so renaming a resource preserves its Terraform address.",
    ...projects
      .filter((p) => p.isDefault)
      .map((p) => "# Map " + p.id + " to the existing default project."),
    ...workspaces
      .filter((w) => w.sourceVersion)
      .map(
        (w) =>
          "# " +
          w.name +
          " changes Terraform from " +
          literal(w.sourceVersion!) +
          " to " +
          literal(w.version) +
          ".",
      ),
  ];
  if (created.length)
    blocks.push(`resource "tfe_project" "${namespace}" {
  for_each = {
${nameMap(created)}
  }

  organization = tfe_organization.this.name
  name         = each.value
}`);
  if (teams.length)
    blocks.push(`resource "tfe_team" "${namespace}" {
  for_each = {
${nameMap(teams)}
  }

  organization                  = tfe_organization.this.name
  name                          = each.value
  allow_member_token_management = false
}`);

  if (workspaces.length) {
    const projectIds = new Map(
      projects.map((p) => [
        p.id,
        p.isDefault
          ? "tfe_organization.this.default_project_id"
          : `tfe_project.${namespace}[${literal(p.id)}].id`,
      ]),
    );
    const entries = workspaces.map((ws) => workspaceEntry(ws, projectIds.get(ws.projectId)));
    blocks.push(`locals {
  ${namespace}_workspaces = {
${entries.join("\n")}
  }
}

resource "tfe_workspace" "${namespace}" {
  for_each = local.${namespace}_workspaces

  organization           = tfe_organization.this.name
  project_id             = each.value.project_id
  name                   = each.value.name
  terraform_version      = each.value.terraform_version
  working_directory      = each.value.working_directory
  auto_apply_run_trigger = false
}

resource "tfe_workspace_settings" "${namespace}" {
  for_each = local.${namespace}_workspaces

  workspace_id              = tfe_workspace.${namespace}[each.key].id
  execution_mode            = each.value.execution_mode
  auto_apply                = false
  assessments_enabled       = false
  global_remote_state       = false
  project_remote_state      = false
  remote_state_consumer_ids = []
}`);
  }
  const mapping = workspaces.length
    ? `{ for source_id, workspace in tfe_workspace.${namespace} : source_id => workspace.id }`
    : "{}";
  blocks.push(`output "${namespace}_workspace_ids" {
  value = ${mapping}
}`);
  return blocks.join("\n\n") + "\n";
}

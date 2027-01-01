import { expect, test } from "vitest";
import { generate } from "./generate.ts";
import { MigrationError, type Inventory, type Workspace } from "./model.ts";

const namespace = "imported_d34db33f";
const workspace: Workspace = {
  id: "ws-api",
  name: "api",
  projectId: "prj-apps",
  version: "1.16.7",
  mode: "remote",
  directory: "services/api",
  stateId: "sv-private",
  warnings: ["private diagnostic"],
  blockers: [],
};
const inventory: Inventory = {
  projects: [
    { id: "prj-empty", name: "Empty project" },
    { id: "prj-main", name: "Renamed default", isDefault: true },
    { id: "prj-apps", name: "Apps" },
  ],
  workspaces: [
    { ...workspace, id: "ws-db", name: "db", projectId: "prj-main", mode: "local", stateId: null },
    workspace,
  ],
  teams: [
    { id: "team-dev", name: "Developers" },
    { id: "team-root", name: "Owners" },
  ],
  warnings: [],
};

test("import preserves empty resources and project membership across source page orders", () => {
  const hcl = generate(inventory, namespace);
  expect(
    generate(
      {
        ...inventory,
        projects: inventory.projects.toReversed(),
        teams: inventory.teams.toReversed(),
        workspaces: inventory.workspaces.toReversed(),
      },
      namespace,
    ),
  ).toBe(hcl);
  expect(hcl).toMatch(/"prj-empty"\s*=\s*"Empty project"/);
  expect(hcl).toMatch(/"ws-api" = \{[^}]*tfe_project\.imported_d34db33f\["prj-apps"\]\.id/);
  expect(hcl).toMatch(/"ws-db" = \{[^}]*tfe_organization\.this\.default_project_id/);
  expect(hcl).toMatch(/terraform_version\s*=\s*"1\.16\.7"/);
  expect(hcl).toMatch(/execution_mode\s*=\s*"local"/);
  expect(hcl).toMatch(/"team-dev"\s*=\s*"Developers"/);
  expect(hcl).not.toMatch(/Owners|Renamed default|sv-private|private diagnostic|tfe_team_access/);
  expect(hcl).toMatch(/auto_apply\s*=\s*false/);
  expect(hcl).toMatch(/remote_state_consumer_ids\s*=\s*\[\]/);
  expect(hcl).toContain('output "imported_d34db33f_workspace_ids"');
  expect(hcl).toContain(
    "for source_id, workspace in tfe_workspace.imported_d34db33f : source_id => workspace.id",
  );
});

test("directory strings cannot inject Terraform expressions or template directives", () => {
  const directory = 'services/"quoted"/${var.management_token}/%{ if true }';
  const hcl = generate({ ...inventory, workspaces: [{ ...workspace, directory }] }, namespace);
  expect(hcl).toContain('"services/\\"quoted\\"/$${var.management_token}/%%{ if true }"');
  expect(() => generate(inventory, 'broken" {}')).toThrow(MigrationError);
  for (const patch of [
    { id: 'ws-"${1}' },
    { name: "platform-bootstrap" },
    { name: "${var.management_token}" },
    { directory: "../secrets" },
    { directory: "/tmp" },
    { directory: 'src"\n}\nresource "injected" "x" {' },
    { version: "latest" },
    { projectId: "missing" },
  ]) {
    expect(() =>
      generate({ ...inventory, workspaces: [{ ...workspace, ...patch }] }, namespace),
    ).toThrow(MigrationError);
  }
});

test("ambiguous IDs cannot merge two workspaces into one transfer target", () => {
  const duplicate = { ...workspace, name: "unrelated" };
  expect(() => generate({ ...inventory, workspaces: [workspace, duplicate] }, namespace)).toThrow(
    MigrationError,
  );
  const hcl = generate({ ...inventory, workspaces: [] }, namespace);
  expect(hcl).not.toContain("tfe_workspace.");
  expect(hcl).toMatch(/value\s*=\s*\{\}/);
});

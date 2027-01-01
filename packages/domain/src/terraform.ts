// Exact releases exercised by tests/cli/check.ts. Keep bootstrap and the
// default for new workspaces pinned independently of future additions.
export const defaultTerraformVersion = "1.17.3";
export const terraformReleases = [
  { version: defaultTerraformVersion, jsonUI: "1.3", minimalRefresh: true },
  { version: "1.16.7", jsonUI: "1.3", minimalRefresh: false },
  { version: "1.15.9", jsonUI: "1.3", minimalRefresh: false },
  { version: "1.14.9", jsonUI: "1.2", minimalRefresh: false },
] as const;

export function terraformRelease(version: unknown) {
  return terraformReleases.find((release) => release.version === version);
}

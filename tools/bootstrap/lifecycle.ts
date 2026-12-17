// These are observations from the installer, never a separately persisted phase.
// A local transition only admits a command to its live preflight checks.
export interface Evidence {
  backend: "uninitialized" | "local" | "cloud" | "unknown";
  config: "local" | "cloud" | "unknown";
  archived: boolean;
  backup: boolean;
  migrated: boolean;
  bindings: boolean;
  seeding: boolean;
  seeded: boolean;
  deploying: boolean;
  deployed: boolean;
  domain: boolean;
  organization: boolean;
  applied: boolean;
  revoked: boolean;
  usableBoot: boolean;
}

const transitions = {
  prepared: ["infra"],
  provisioned: ["seed", "infra"],
  seeded: ["deploy"],
  deployed: ["domain"],
  attached: ["probe", "org", "org-owner", "revoke"],
  recovery: ["org-owner", "probe", "revoke"],
  applied: ["cutover", "probe", "revoke"],
  verifying: ["verify"],
  managed: ["release", "gateway", "verify", "probe"],
  "managed without backup": ["release", "gateway", "probe"],
  "inspect seed upload": [],
  "inspect initial deployment": [],
  "inspect migration": [],
  "inspect installation": [],
} as const;

export function lifecycle(e: Evidence) {
  const migration =
    e.archived || e.backup || e.migrated || e.config === "cloud" || e.backend === "cloud";
  if (migration) {
    if (e.config !== "cloud" || e.backend !== "cloud" || !e.archived || !e.seeded || !e.applied)
      return "inspect migration";
    if (!e.backup) return e.migrated ? "managed without backup" : "inspect migration";
    return e.migrated ? "managed" : "verifying";
  }
  if (e.config !== "local" || e.backend === "unknown") return "inspect installation";
  if (e.seeding) return "inspect seed upload";
  if (e.deploying) return "inspect initial deployment";
  if (e.applied || e.revoked || e.organization || e.domain) {
    if (!e.domain || !e.deployed || !e.seeded || !e.bindings || e.backend !== "local")
      return "inspect installation";
    if (e.applied) return e.organization ? "applied" : "inspect installation";
    if (e.revoked || e.organization || !e.usableBoot) return "recovery";
    return "attached";
  }
  if (e.deployed || e.seeded) {
    if (!e.seeded || !e.bindings || e.backend !== "local") return "inspect installation";
    return e.deployed ? "deployed" : "seeded";
  }
  if (e.bindings && e.backend !== "local") return "inspect installation";
  return e.bindings ? "provisioned" : "prepared";
}

export function commands(phase: ReturnType<typeof lifecycle>): readonly string[] {
  return transitions[phase];
}

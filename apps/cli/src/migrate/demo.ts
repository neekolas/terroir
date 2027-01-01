import { createHash } from "node:crypto";
import {
  MigrationError,
  type Api,
  type Inventory,
  type Resource,
  type Workspace,
} from "./model.ts";

const shared = "prj-SharedServices01";
const apps = "prj-Applications001";
const legacy = "1.12.2";

function snapshot(workspace: Workspace) {
  const { name, serial, version } = workspace;
  const suffix = String(serial).padStart(12, "0");
  const value = { value: name, type: "string" };
  return Buffer.from(
    JSON.stringify(
      {
        version: 4,
        terraform_version: version,
        serial,
        lineage: "ab082390-cd90-4e06-8a63-" + suffix,
        outputs: { deployment: value },
        resources: [
          {
            mode: "managed",
            type: "terraform_data",
            name: "deployment",
            provider: 'provider["terraform.io/builtin/terraform"]',
            instances: [
              {
                schema_version: 0,
                attributes: {
                  id: "55ccb97f-11bf-4523-aee4-" + suffix,
                  input: value,
                  output: value,
                  triggers_replace: null,
                },
                sensitive_attributes: [],
              },
            ],
          },
        ],
        check_results: null,
      },
      null,
      2,
    ) + "\n",
  );
}

export function demoInventory(): Inventory {
  function workspace(
    projectId: string,
    name: string,
    version: string,
    serial?: number,
    warnings: string[] = [],
  ): Workspace {
    const w: Workspace = {
      id: "ws-" + name,
      name,
      projectId,
      version,
      mode: name === "networking" ? "local" : "remote",
      directory: "infra/" + name,
      stateId: serial === undefined ? null : "sv-" + name + "-" + serial,
      warnings,
      blockers: version === legacy ? ["Choose a supported Terraform version."] : [],
    };
    if (serial !== undefined) {
      w.serial = serial;
      w.bytes = snapshot(w).length;
    }
    return w;
  }

  return {
    projects: [
      { id: shared, name: "Shared Services" },
      { id: apps, name: "Applications" },
      { id: "prj-DataPlatform001", name: "Data Platform" },
    ],
    teams: [
      { id: "team-Platform", name: "platform" },
      { id: "team-Developers", name: "developers" },
    ],
    workspaces: [
      workspace(shared, "networking", "1.16.7", 82),
      workspace(shared, "observability", "1.17.3"),
      workspace(apps, "api-dev", "1.17.3", 137),
      workspace(apps, "api-staging", "1.15.9", 54, [
        "Replace the VCS connection with GitHub Actions.",
      ]),
      workspace(apps, "api-prod", "1.14.9", 213, [
        "Supply two sensitive variables before running Terraform.",
      ]),
      workspace(apps, "legacy-billing", legacy, 46),
    ],
    warnings: [],
  };
}

// The same transfer drives both demos and real imports. No demo request leaves this process.
export function demoApis(data: Inventory): {
  source: Api;
  destination: Api;
  targets: Record<string, string>;
} {
  const targets = Object.fromEntries(data.workspaces.map((w) => [w.id, "ws-imported-" + w.name]));
  const source = demoInventory().workspaces;
  return {
    source: adapter("https://app.terraform.io", source),
    destination: adapter("https://tf.acme.example", data.workspaces, targets),
    targets,
  };
}

function adapter(origin: string, workspaces: Workspace[], targets?: Record<string, string>): Api {
  const rows = new Map(workspaces.map((w) => [targets?.[w.id] ?? w.id, w]));
  const locks = new Map<string, string>();
  const current = new Map<string, Resource>();
  const downloads = new Map<string, Uint8Array>();
  const uploads = new Map<string, { workspace: string; ticket: Resource }>();

  function commit(workspace: string, id: string, bytes: Uint8Array) {
    const state = JSON.parse(Buffer.from(bytes).toString());
    const url = origin + "/api/v2/state-versions/" + id + "/download";
    downloads.set(url, bytes.slice());
    current.set(workspace, {
      id,
      type: "state-versions",
      attributes: {
        status: "finalized",
        "is-current": true,
        "marker-pending": false,
        serial: state.serial,
        lineage: state.lineage,
        "terraform-version": state.terraform_version,
        size: bytes.length,
        "hosted-state-download-url": url,
        md5: createHash("md5").update(bytes).digest("hex"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      relationships: { workspace: { data: { id: workspace } } },
    });
  }
  if (!targets) for (const w of workspaces) if (w.stateId) commit(w.id, w.stateId, snapshot(w));

  function details(id: string): Resource {
    const w = rows.get(id);
    if (!w) throw new MigrationError("Unknown demo workspace.");
    const state = current.get(id);
    return {
      id,
      type: "workspaces",
      attributes: {
        name: w.name,
        "terraform-version": w.version,
        "execution-mode": w.mode,
        "working-directory": w.directory,
        "iac-managed": !!targets,
        "auto-apply": false,
        "global-remote-state": false,
        "project-remote-state": false,
        locked: locks.has(id),
        [targets ? "lock-reason" : "locked-reason"]: locks.get(id) ?? null,
        permissions: { "can-read-state-versions": true, "can-lock": true, "can-unlock": true },
      },
      relationships: {
        organization: { data: { id: "acme" } },
        project: { data: { id: w.projectId } },
        "current-state-version": { data: state ? { id: state.id } : null },
      },
    };
  }

  return {
    endpoint: { origin, org: "acme", token: "" },
    async get(path) {
      const [, kind, id, action] = path.split("?")[0].split("/");
      if (kind === "state-versions") {
        for (const state of current.values()) if (state.id === id) return state;
        for (const { ticket } of uploads.values()) if (ticket.id === id) return ticket;
      }
      if (kind !== "workspaces" || !rows.has(id)) return null;
      if (action === "current-state-version") return current.get(id) ?? null;
      return details(id);
    },
    async list(path) {
      const [, , id, action] = path.split("?")[0].split("/");
      const state = current.get(id);
      return action === "state-versions" && state ? [state] : [];
    },
    async post(path, body) {
      const [, , id, action, operation] = path.split("/");
      details(id);
      if (action === "actions" && operation === "lock" && !locks.has(id)) {
        locks.set(id, (body as { reason: string }).reason);
        return details(id);
      }
      if (action === "actions" && operation === "unlock" && locks.delete(id)) return details(id);
      if (!targets || action !== "state-versions" || !locks.has(id) || current.has(id))
        throw new MigrationError("This demo workspace cannot accept that change.");
      const { attributes } = (body as { data: Resource }).data;
      const version = "sv-" + id;
      const url = origin + "/signed/" + version + "/upload";
      const ticket = {
        id: version,
        type: "state-versions",
        attributes: { ...attributes, status: "pending", "hosted-state-upload-url": url },
      };
      uploads.set(url, { workspace: id, ticket });
      return ticket;
    },
    async download(url, maxBytes) {
      const bytes = downloads.get(url);
      if (!bytes || bytes.length > maxBytes)
        throw new MigrationError("Demo state download failed.");
      return Uint8Array.from(bytes);
    },
    async upload(url, bytes) {
      const pending = uploads.get(url);
      if (
        !pending ||
        !locks.has(pending.workspace) ||
        current.has(pending.workspace) ||
        createHash("md5").update(bytes).digest("hex") !== pending.ticket.attributes.md5
      )
        throw new MigrationError("Demo state upload failed.");
      commit(pending.workspace, pending.ticket.id, bytes);
      uploads.delete(url);
    },
  };
}

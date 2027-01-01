import {
  defaultTerraformVersion,
  terraformRelease,
  terraformReleases,
} from "@terroir-infra/domain";
import { dashboard } from "../ownership";
import { fail, type Ctx, type Row } from "../platform";

export const defaultProject = "prj-Defau1tProject11";
export const bootstrapName = "platform-bootstrap";
export type Mode = "remote" | "local";
export type Tag = { key: string; value: string };
export interface Settings {
  managed: boolean;
  description: string;
  tags: Tag[];
  mode: Mode | null;
}
export interface WorkspaceSettings extends Settings {
  terraformVersion: string;
  workingDirectory: string;
  autoApply: boolean;
  speculativeEnabled: boolean;
  allowDestroyPlan: boolean;
  globalRemoteState: boolean;
  projectRemoteState: boolean;
  assessmentsEnabled: boolean;
  autoApplyRunTrigger: boolean;
  queueAllRuns: boolean;
  fileTriggersEnabled: boolean;
  structuredRunOutputEnabled: boolean;
  sourceName: string;
  sourceUrl: string;
}

function object(raw: unknown): Row {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Row;
  fail(422, "Expected a JSON object.");
}

export async function data(c: Ctx) {
  const doc = await c.req.json<unknown>().catch(() => fail(400, "Expected a JSON document."));
  return object(doc).data;
}

export function resources(input: unknown, type: string) {
  if (!Array.isArray(input) || input.length > 1000)
    fail(422, "Expected up to 1000 related resources.");
  return input.map((value: unknown) => {
    const item = object(value);
    if (item.type !== type) fail(422, "Expected " + type + ".");
    return item;
  });
}

export async function document(c: Ctx, type: string, target?: string) {
  const item = object(await data(c));
  if (item.type !== type || (item.id !== undefined && item.id !== target))
    fail(422, "Resource does not match the request.");
  const attrs = item.attributes === undefined ? {} : object(item.attributes);
  const rels = item.relationships === undefined ? {} : object(item.relationships);
  return { attrs, rels };
}

function string(value: unknown, key: string, max = 1024) {
  if (
    typeof value !== "string" ||
    value.length > max ||
    value.includes("\0") ||
    /\p{Surrogate}/u.test(value)
  )
    fail(422, "Invalid " + key + ".");
  return value;
}

export function resourceId(value: unknown) {
  const id = string(value, "id", 128);
  if (!id) fail(422, "An id is required.");
  return id;
}

function bool(value: unknown) {
  if (typeof value !== "boolean") fail(422, "Expected a boolean setting.");
  return value;
}

export function mode(value: unknown): Mode {
  if (value === "remote" || value === "local") return value;
  fail(422, "Execution mode must be remote or local.");
}

export function name(value: unknown, project = false) {
  const s = string(value, "name", project ? 100 : 90);
  if (s.trim() !== s || !(project ? /^[a-zA-Z0-9 _-]+$/ : /^[a-zA-Z0-9_-]+$/).test(s))
    fail(422, "Invalid name. Use letters, numbers, hyphens or underscores.");
  return s;
}

// Legacy tag names represent the subset of bindings with no value.
export function legacyTag(tag: Tag) {
  return tag.value === "";
}

export function tagId(key: string) {
  return "tag-" + encodeURIComponent(key);
}

function keyFromTagId(id: unknown) {
  if (typeof id === "string" && id.startsWith("tag-")) {
    try {
      return decodeURIComponent(id.slice(4));
    } catch {
      fail(422, "Invalid tag id.");
    }
  }
  fail(422, "Expected a tag name or id.");
}

export function parseTags(input: unknown, flat = false, existing: Tag[] = []) {
  const seen = new Set<string>();
  return resources(input, flat ? "tags" : "tag-bindings").map((item) => {
    const attrs = item.attributes === undefined ? {} : object(item.attributes);
    const key = string(flat ? (attrs.name ?? keyFromTagId(item.id)) : attrs.key, "tag key", 128);
    if (!key.trim() || /[\r\n,]/.test(key) || seen.has(key))
      fail(422, "Expected distinct, nonempty tag keys.");
    seen.add(key);
    return {
      key,
      value: flat
        ? (existing.find((t) => t.key === key)?.value ?? "")
        : attrs.value === undefined
          ? ""
          : string(attrs.value, "tag value", 256),
    };
  });
}

export function mergeTags(tags: Tag[], updates: Tag[], remove = false) {
  const map = new Map(tags.map((t) => [t.key, t]));
  for (const tag of updates) {
    if (remove) map.delete(tag.key);
    else map.set(tag.key, tag);
  }
  if (map.size > 25) fail(422, "At most 25 tags can be assigned.");
  return [...map.values()];
}

function readMode(attrs: Row, key: string, previous: Mode | null) {
  const overwrite =
    attrs["setting-overwrites"] === undefined
      ? undefined
      : object(attrs["setting-overwrites"])[key];
  if (attrs["agent-pool-id"] || attrs["default-agent-pool-id"])
    fail(422, "Agent pools are unavailable.");
  const selected = attrs[key] === undefined ? undefined : mode(attrs[key]);
  if (overwrite !== undefined && !bool(overwrite)) return null;
  if (key === "execution-mode" && "operations" in attrs) {
    if (selected) fail(422, "Set execution-mode or operations, not both.");
    return bool(attrs.operations) ? "remote" : "local";
  }
  return selected ?? previous;
}

export function projectId(rels: Row, fallback = defaultProject) {
  if (!("project" in rels)) return fallback;
  const item = object(object(rels.project).data);
  if (item.type !== "projects") fail(422, "Expected a project.");
  return resourceId(item.id);
}

export function settings(c: Ctx, attrs: Row, rels: Row, old?: Settings): Settings {
  let tags = old?.tags ?? [];
  if ("tag-names" in attrs) {
    const names = attrs["tag-names"];
    if (!Array.isArray(names)) fail(422, "Expected a list of tag names.");
    tags = mergeTags(
      tags.filter((tag) => !legacyTag(tag)),
      parseTags(
        names.map((name) => ({ type: "tags", attributes: { name } })),
        true,
        tags,
      ),
    );
  }
  if ("tag-bindings" in rels) tags = mergeTags([], parseTags(object(rels["tag-bindings"]).data));
  if ("tags" in rels) tags = mergeTags(tags, parseTags(object(rels.tags).data, true, tags));
  if (attrs["auto-destroy-at"] || attrs["auto-destroy-activity-duration"])
    fail(422, "Automatic destruction is unavailable.");
  return {
    description:
      attrs.description === undefined
        ? (old?.description ?? "")
        : string(attrs.description, "description", 2048),
    managed: !dashboard(c),
    tags,
    mode: readMode(attrs, "default-execution-mode", old?.mode ?? null),
  };
}

export function workspaceSettings(
  c: Ctx,
  attrs: Row,
  rels: Row,
  bootstrap: boolean,
  old?: WorkspaceSettings,
): WorkspaceSettings {
  if (attrs["vcs-repo"] != null)
    fail(
      422,
      "VCS webhooks are unavailable. Configure GitHub Actions inbound OIDC trust rules instead.",
    );
  const release = terraformRelease(
    "terraform-version" in attrs
      ? attrs["terraform-version"]
      : (old?.terraformVersion ?? defaultTerraformVersion),
  );
  if (!release)
    fail(
      422,
      "Select a supported Terraform version from " +
        terraformReleases.map((r) => r.version).join(", ") +
        ".",
    );
  if (bootstrap && release.version !== defaultTerraformVersion)
    fail(422, "Bootstrap requires Terraform " + defaultTerraformVersion + ".");
  const path =
    attrs["working-directory"] === undefined
      ? (old?.workingDirectory ?? "")
      : string(attrs["working-directory"], "working directory", 512);
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").includes("..") ||
    /^[A-Za-z]:/.test(path)
  )
    fail(422, "Working directory must stay within the configuration.");
  const flag = (key: string, current = false) => (key in attrs ? bool(attrs[key]) : current);
  const result = {
    ...settings(c, attrs, rels, old),
    mode: readMode(attrs, "execution-mode", old?.mode ?? null),
    workingDirectory: path,
    terraformVersion: release.version,
    autoApply: flag("auto-apply", old?.autoApply),
    autoApplyRunTrigger: flag("auto-apply-run-trigger", old?.autoApplyRunTrigger),
    speculativeEnabled: flag("speculative-enabled", old?.speculativeEnabled ?? !bootstrap),
    allowDestroyPlan: flag("allow-destroy-plan", old?.allowDestroyPlan ?? true),
    queueAllRuns: flag("queue-all-runs", old?.queueAllRuns),
    fileTriggersEnabled: flag("file-triggers-enabled", old?.fileTriggersEnabled ?? true),
    structuredRunOutputEnabled: flag(
      "structured-run-output-enabled",
      old?.structuredRunOutputEnabled,
    ),
    assessmentsEnabled: flag("assessments-enabled", old?.assessmentsEnabled),
    globalRemoteState: flag("global-remote-state", old?.globalRemoteState),
    projectRemoteState: flag("project-remote-state", old?.projectRemoteState),
    sourceName: old?.sourceName ?? string(attrs["source-name"] ?? "", "source name"),
    sourceUrl: old?.sourceUrl ?? string(attrs["source-url"] ?? "", "source URL"),
  };
  if (result.sourceUrl && !/^https?:\/\//i.test(result.sourceUrl))
    fail(422, "Use an HTTP or HTTPS source URL.");
  if (result.globalRemoteState && result.projectRemoteState)
    fail(
      422,
      "Project remote state cannot be enabled when global remote state sharing is enabled",
      "invalid attribute",
    );
  if (
    bootstrap &&
    (result.mode === "local" ||
      result.autoApply ||
      result.autoApplyRunTrigger ||
      result.speculativeEnabled ||
      result.globalRemoteState ||
      result.projectRemoteState)
  )
    fail(
      422,
      "Bootstrap requires remote execution and owner approval. Disable automatic apply, speculation and output sharing.",
    );
  if (bootstrap) result.mode = "remote";
  return result;
}

import {
  defaultTerraformVersion,
  terraformRelease,
} from "../../../packages/domain/src/terraform.ts";
import type { Phase, PhaseResult } from "../../../packages/runner-port/src/index.ts";
import { mask, type Secret } from "./mask.ts";

// Stream structural progress only for the pinned release and its JSON UI.
// Text that can contain values waits for the plan and state to be available.
const actions = new Map([
  ["create", ["Creating", "Created"]],
  ["read", ["Reading", "Read"]],
  ["update", ["Updating", "Updated"]],
  ["replace", ["Replacing", "Replaced"]],
  ["delete", ["Deleting", "Deleted"]],
  ["import", ["Importing", "Imported"]],
  ["move", ["Moving", "Moved"]],
  ["remove", ["Removing", "Removed"]],
]);

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return typeof value === "object" && value !== null ? (value as Row) : {};
}

// Keys on parent modules can contain the same values as keys on resources.
function hideKeys(text: string) {
  return text.replace(/(?<=[\p{ID_Continue}\]-])\["(?:[^"\\]|\\.)*"\]/gu, "[…]");
}

function resource(value: unknown) {
  const {
    addr,
    module,
    resource,
    resource_type: type,
    resource_name: name,
    resource_key: key,
  } = row(value);
  if (
    typeof addr !== "string" ||
    typeof module !== "string" ||
    typeof resource !== "string" ||
    typeof type !== "string" ||
    typeof name !== "string" ||
    addr.length > 8192 ||
    addr !== (module && module + ".") + resource
  )
    return "a resource";
  const identifier = /^[\p{ID_Start}_][\p{ID_Continue}-]*$/u;
  if (!identifier.test(type) || !identifier.test(name)) return "a resource";
  const path = module ? hideKeys(module) + "." : "";
  if (!/^(?:module\.[\p{ID_Start}_][\p{ID_Continue}-]*(?:\[(?:\d+|…)\])?\.)*$/u.test(path))
    return "a resource";
  const index =
    key === null
      ? ""
      : typeof key === "string"
        ? "[…]"
        : typeof key === "number" && Number.isSafeInteger(key) && key >= 0
          ? "[" + key + "]"
          : null;
  const prefix = resource.startsWith("data.")
    ? "data."
    : resource.startsWith("ephemeral.")
      ? "ephemeral."
      : "";
  const label = prefix + type + "." + name + index;
  return index !== null && hideKeys(resource) === label ? path + label : "a resource";
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

// Use the original decimal tokens, including those inside lists and objects.
// Node 24 supports JSON.rawJSON, but the shared TypeScript lib targets ES2023.
function outputs(line: string) {
  const json = JSON as JSON & { rawJSON(text: string): unknown };
  return row(
    JSON.parse(line, (_, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && context?.source ? json.rawJSON(context.source) : value,
    ).outputs,
  );
}

function place(diagnostic: Row) {
  const { filename, start } = row(diagnostic.range);
  const line = row(start).line;
  return typeof filename === "string" && Number.isSafeInteger(line)
    ? filename + " line " + line
    : "";
}

function diagnostic(item: Row, level: string) {
  const { code, values } = row(item.snippet);
  const used = (Array.isArray(values) ? values : [])
    .map(row)
    .map(({ traversal, statement }) => "      " + text(traversal) + " " + text(statement) + "\n")
    .join("");
  const address = text(item.address);
  const detail = text(item.detail);
  return (
    "\n" +
    level +
    ": " +
    text(item.summary) +
    "\n" +
    (address && "  with " + address + "\n") +
    (place(item) && "  on " + place(item) + "\n") +
    (text(code) && "    " + text(code) + "\n") +
    used +
    (detail && "\n" + detail.trimEnd() + "\n") +
    "\n"
  );
}

// The cloud CLI and its integration tests expect Terraform's summary format.
// Use validated counts and wait until the exit code is known.
function applySummary(changes: Row) {
  const { add, change, remove, import: imports, operation } = changes;
  if (
    ![add, change, remove, imports].every(
      (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
    )
  )
    return;
  if (operation === "destroy") return `Destroy complete! Resources: ${remove} destroyed.\n`;
  if (operation !== "apply") return;
  const imported = imports ? `${imports} imported, ` : "";
  return `Apply complete! Resources: ${imported}${add} added, ${change} changed, ${remove} destroyed.\n`;
}

const recordLimit = 1024 * 1024;
const detailLimit = 4 * recordLimit;

export class ProtectedLog {
  private readonly phase: Phase | "init";
  private readonly release: ReturnType<typeof terraformRelease>;
  private messages = "";
  private stderrText = "";
  private stderrOverflow = false;
  private diagnostics = "";
  private locations = "";
  private omitted = false;
  private ephemeral = false;
  private ready = false;
  private incomplete = false;
  private line: string | null = "";
  private summary?: string;

  constructor(phase: Phase | "init", version: string = defaultTerraformVersion) {
    this.phase = phase;
    this.release = terraformRelease(version);
  }

  success(result: PhaseResult) {
    if (this.phase === "apply") return this.summary ?? "Apply complete!\n";
    if (!result.hasChanges) return "No changes.\n";
    const imports = result.resourceImports ? `${result.resourceImports} to import, ` : "";
    const {
      resourceAdditions: add,
      resourceChanges: change,
      resourceDestructions: remove,
    } = result;
    return `Plan: ${imports}${add} to add, ${change} to change, ${remove} to destroy.\n`;
  }

  // Reserve a separate budget for diagnostics. A chatty provisioner must not
  // displace the error that explains a failed apply.
  private append(message: string) {
    if (this.messages.length + message.length > detailLimit) this.omitted = true;
    else this.messages += message;
  }

  stderr(chunk: string) {
    if (this.stderrText.length + chunk.length > recordLimit) {
      this.stderrText = "";
      this.stderrOverflow = true;
      this.omitted = true;
    }
    if (!this.stderrOverflow) this.stderrText += chunk;
  }

  get canShowDetails() {
    return this.ready && !this.ephemeral && !this.incomplete && this.line === "";
  }

  async details(secrets: Secret[] | null, plan = "", signal?: AbortSignal) {
    // Terraform's summary can contain a number that is also a secret input.
    // Always emit the independently counted summary after masking the diff.
    plan = plan.replace(
      /^Plan: (?:\d+ to import, )?\d+ to add, \d+ to change, \d+ to destroy\.\n?/m,
      "",
    );
    const more = this.omitted ? "Some messages were too long to show.\n" : "";
    // An ephemeral value never appears in the state or the plan. A missing
    // version or partial event can also mean we missed an ephemeral operation.
    if (this.canShowDetails && secrets) {
      const texts = [this.messages, this.stderrText, this.diagnostics, plan].map((part) =>
        // Remove framing before masking so it cannot split a known value.
        hideKeys(part.replaceAll("\x02", "").replaceAll("\x03", "")).replace(
          /\/signed\/[^\s"']+/g,
          "/signed/[sensitive]",
        ),
      );
      const masked = await mask(texts, secrets, signal).catch(() => null);
      if (masked)
        return (
          masked
            .filter(Boolean)
            .map((part) => (part.endsWith("\n") ? part : part + "\n"))
            .join("") + more
        );
    }
    const reason = this.ephemeral
      ? "this run uses ephemeral values"
      : "secrets could not be masked";
    return this.locations + "Terraform details are hidden because " + reason + ".\n" + more;
  }

  // Only complete newline-framed records can emit text. Drop an oversized
  // record through its delimiter, even when its suffix looks like a new event.
  write(chunk: string) {
    let output = "";
    for (let at = 0; at < chunk.length;) {
      const newline = chunk.indexOf("\n", at);
      const end = newline < 0 ? chunk.length : newline;
      if (this.line !== null)
        this.line =
          this.line.length + end - at > recordLimit ? null : this.line + chunk.slice(at, end);
      if (newline < 0) break;
      if (this.line === null) this.omitted = this.incomplete = true;
      if (this.line) {
        try {
          output += this.event(this.line);
        } catch {
          // Even a value too deep to render must not stop the pipe reader.
          this.incomplete = true;
        }
      }
      this.line = "";
      at = end + 1;
    }
    return output;
  }

  private event(line: string) {
    // Terraform 1.14.9 writes this fixed notice as two plain lines even
    // with init -json. Drop both. Any other malformed line hides details.
    if (
      this.ready &&
      this.phase === "init" &&
      this.release?.version === "1.14.9" &&
      (line === 'Successfully configured the backend "http"! Terraform will automatically' ||
        line === "use this backend unless the backend configuration changes.")
    )
      return "";
    const event = row(JSON.parse(line));
    if (event["@module"] !== "terraform.ui") return "";
    if (event.type === "version") {
      this.ready =
        !!this.release &&
        event.terraform === this.release.version &&
        event.ui === this.release.jsonUI;
      if (!this.ready) this.incomplete = true;
      return "";
    }
    if (!this.ready) return "";
    const hook = row(event.hook);
    const target = resource(hook.resource);
    const seconds = hook.elapsed_seconds;
    const elapsed =
      typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0
        ? " after " + seconds + "s"
        : "";
    switch (event.type) {
      case "diagnostic": {
        const level = event["@level"] === "warn" ? "Warning" : "Error";
        const item = row(event.diagnostic);
        const message = diagnostic(item, level);
        if (this.diagnostics.length + message.length > recordLimit) this.omitted = true;
        else {
          this.diagnostics += message;
          const location = place(item);
          this.locations += level + (location && " in " + location) + ".\n";
        }
        return "";
      }
      case "init_output":
      case "log":
        if (typeof event["@message"] === "string") this.append(event["@message"] + "\n");
        return "";
      case "outputs":
        if (this.phase === "apply")
          for (const [name, raw] of Object.entries(outputs(line))) {
            const output = row(raw);
            const value = output.sensitive === false ? JSON.stringify(output.value) : "[sensitive]";
            if (value !== undefined) this.append(name + " = " + value + "\n");
          }
        return "";
      case "provision_start":
        return "Provisioning " + target + ".\n";
      case "provision_progress":
        if (typeof hook.output === "string") this.append(target + ": " + hook.output + "\n");
        return "";
      case "provision_complete":
        return "Provisioned " + target + ".\n";
      case "ephemeral_op_start":
      case "ephemeral_op_progress":
      case "ephemeral_op_complete":
      case "ephemeral_op_errored":
        this.ephemeral = true;
        return hook.resource ? "Ephemeral operation on " + target + elapsed + ".\n" : "";
      case "refresh_start":
        return "Refreshing " + target + ".\n";
      case "refresh_complete":
        if (typeof hook.id_value === "string") this.append(target + ": id=" + hook.id_value + "\n");
        return "Refreshed " + target + ".\n";
      case "resource_drift":
        return "Drift detected for " + resource(row(event.change).resource) + ".\n";
      case "planned_change": {
        const { action, resource: target } = row(event.change);
        if (this.phase === "plan" && typeof action === "string" && actions.has(action))
          return "Plan to " + action + " " + resource(target) + ".\n";
        return "";
      }
      case "provision_errored":
        return "Provisioning failed for " + target + ".\n";
      case "change_summary":
        if (this.phase === "apply") this.summary = applySummary(row(event.changes));
        return "";
    }
    if (typeof hook.action !== "string") return "";
    const verbs = actions.get(hook.action);
    if (!verbs) return "";
    switch (event.type) {
      case "apply_start":
        return verbs[0] + " " + target + ".\n";
      case "apply_progress":
        return "Still " + verbs[0].toLowerCase() + " " + target + elapsed + ".\n";
      case "apply_complete":
        if (typeof hook.id_value === "string") this.append(target + ": id=" + hook.id_value + "\n");
        return verbs[1] + " " + target + elapsed + ".\n";
      case "apply_errored":
        return "Failed to " + hook.action + " " + target + ".\n";
      default:
        return "";
    }
  }
}

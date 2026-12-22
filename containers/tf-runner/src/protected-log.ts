import type { Phase, PhaseResult } from "../../../packages/runner-port/src/index.ts";
import { mask, type Secret } from "./mask.ts";

// Terraform 1.17.3 JSON UI 1.3. The human message, IDs, diagnostic details,
// provisioner output and even instance keys can contain current or prior state.
// Only errors show Terraform's own text, after known secrets are masked.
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

function resource(value: unknown) {
  const r = row(value);
  const type = r.resource_type;
  const name = r.resource_name;
  const identifier = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
  if (
    r.module === "" &&
    r.resource_key === null &&
    r.resource_key_unknown === undefined &&
    typeof type === "string" &&
    typeof name === "string" &&
    identifier.test(type) &&
    identifier.test(name) &&
    r.addr === type + "." + name &&
    r.resource === r.addr
  )
    return type + "." + name;
  return "a resource";
}

function place(diagnostic: Row) {
  const { filename, start } = row(diagnostic.range);
  return typeof filename === "string" ? `${filename} line ${row(start).line}` : "";
}

// The cloud CLI and its integration tests expect Terraform's summary format.
// Never forward @message or report a phase success before checking the exit code.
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

const errorLimit = 1024 * 1024;

export class ProtectedLog {
  private readonly phase: Phase | "init";
  private readonly errors: Row[] = [];
  private errorSize = 0;
  private omitted = false;
  private ephemeral = false;
  private ready = false;
  private line: string | null = "";
  private summary?: string;

  constructor(phase: Phase | "init") {
    this.phase = phase;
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

  // Report the errors once Terraform has stopped and its secrets are known.
  // Pass null when they are not. The place still comes from the source code.
  async failure(secrets: Secret[] | null) {
    // Terraform keeps ephemeral values out of the state and the plan, so
    // nothing here can recognize one.
    const reason = this.ephemeral
      ? "this run uses ephemeral values"
      : "its secrets could not be masked";
    const more = this.omitted ? "Some messages were too long to show.\n" : "";
    if (!this.errors.length) return more;
    if (secrets && !this.ephemeral) {
      const texts = this.errors.flatMap(({ summary, address, detail, snippet }) => {
        const { code, values } = row(snippet);
        const used = (Array.isArray(values) ? values : [])
          .map(row)
          .map(({ traversal, statement }) => `      ${traversal} ${statement}\n`);
        return [summary, address, code, used.join(""), detail].map((text) =>
          typeof text === "string" ? text : "",
        );
      });
      const masked = await mask(texts, secrets).catch(() => null);
      if (masked)
        return (
          this.errors
            .map((error, index) => {
              const [summary, address, code, used, detail] = masked.slice(index * 5);
              return (
                `\nError: ${summary}\n` +
                (address && `  with ${address}\n`) +
                (place(error) && `  on ${place(error)}\n`) +
                (code && `    ${code}\n`) +
                used +
                (detail && `\n${detail.trimEnd()}\n`)
              );
            })
            .join("") +
          "\n" +
          more
        );
    }
    return (
      this.errors
        .map((error) => `Terraform reported an error${place(error) && ` in ${place(error)}`}.\n`)
        .join("") +
      `The error text is hidden because ${reason}.\n` +
      more
    );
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
          this.line.length + end - at > errorLimit ? null : this.line + chunk.slice(at, end);
      if (newline < 0) break;
      if (this.line === null) this.omitted = true;
      if (this.line) output += this.event(this.line);
      this.line = "";
      at = end + 1;
    }
    return output;
  }

  private event(line: string) {
    let event: Row;
    try {
      event = row(JSON.parse(line));
    } catch {
      return "";
    }
    if (event["@module"] !== "terraform.ui") return "";
    if (event.type === "version") {
      this.ready = event.terraform === "1.17.3" && event.ui === "1.3";
      return "";
    }
    if (!this.ready) return "";
    const hook = row(event.hook);
    switch (event.type) {
      case "diagnostic":
        if (event["@level"] === "warn") return "Terraform reported a warning.\n";
        if (event["@level"] !== "error") return "";
        this.errorSize += line.length;
        if (this.errorSize > errorLimit) this.omitted = true;
        else this.errors.push(row(event.diagnostic));
        return "";
      case "ephemeral_op_start":
        this.ephemeral = true;
        return "";
      case "refresh_start":
        return "Refreshing " + resource(hook.resource) + ".\n";
      case "resource_drift":
        return "Drift detected for " + resource(row(event.change).resource) + ".\n";
      case "planned_change": {
        const { action, resource: target } = row(event.change);
        if (this.phase === "plan" && typeof action === "string" && actions.has(action))
          return "Plan to " + action + " " + resource(target) + ".\n";
        return "";
      }
      case "provision_errored":
        return "Provisioning failed for " + resource(hook.resource) + ".\n";
      case "change_summary":
        if (this.phase === "apply") this.summary = applySummary(row(event.changes));
        return "";
    }
    if (typeof hook.action !== "string") return "";
    const verbs = actions.get(hook.action);
    if (!verbs) return "";
    const target = resource(hook.resource);
    switch (event.type) {
      case "apply_start":
        return verbs[0] + " " + target + ".\n";
      case "apply_progress":
        return "Still " + verbs[0].toLowerCase() + " " + target + ".\n";
      case "apply_complete":
        return verbs[1] + " " + target + ".\n";
      case "apply_errored":
        return "Failed to " + hook.action + " " + target + ".\n";
      default:
        return "";
    }
  }
}

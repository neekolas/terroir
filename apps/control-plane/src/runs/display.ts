// Terraform's human "show" consumes jsonformat.Plan. Build only the shapes
// required by the renderer. Never return a provider value, nested key, import
// ID, prior state, variable or configuration.
import { getManyValues, none } from "stream-chain/core";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { stringer } from "stream-json/core/stringer.js";
import { ApiError, fail, type Row } from "../platform";

const unsupported = (): never =>
  fail(
    422,
    "Cannot display this plan safely. Use terraform show -json in a protected environment.",
  );
const tooLarge = (): never =>
  fail(413, "Plan display is too large. Use terraform show -json in a protected environment.");

const formatVersion = "1.2";
const maxDisplay = 4 * 1024 * 1024;
const maxPackedLength = 8192;
const sections = new Set([
  "resource_changes",
  "resource_drift",
  "relevant_attributes",
  "output_changes",
]);
// A new plan section may describe additional work. Only skip known metadata.
const metadata = new Set([
  "terraform_version",
  "variables",
  "planned_values",
  "prior_state",
  "configuration",
  "checks",
  "timestamp",
  "applyable",
  "complete",
]);
const unsupportedSections = new Set([
  "action_invocations",
  "deferred_action_invocations",
  "deferred_changes",
]);

const supportedActions = new Set([
  "no-op",
  "read",
  "create",
  "update",
  "delete",
  "forget",
  "create,delete",
  "delete,create",
  "forget,create",
  "create,forget",
]);

function actions(change: Row): string[] {
  const list = change.actions;
  if (
    !Array.isArray(list) ||
    !list.every((a) => typeof a === "string" && !a.includes(",")) ||
    !supportedActions.has(list.join(","))
  )
    return unsupported();
  return list;
}

function label(value: unknown) {
  if (typeof value !== "string" || !value || /\p{Cc}/u.test(value)) return unsupported();
  return value;
}
const optionalLabel = (value: unknown) => (value == null ? undefined : label(value));
function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) return unsupported();
  return value as Row;
}

function hasUnknown(value: unknown): boolean {
  if (value && typeof value === "object") return Object.values(value).some(hasUnknown);
  return value === true;
}

function topLevel(path: unknown) {
  if (!Array.isArray(path)) return unsupported();
  return path.slice(0, 1).map(label);
}

type Block = { block: { attributes: Row } };
type Schema = Record<string, Record<string, Block>>;

// Use two distinct opaque strings for a changed value. Terraform computes
// each attribute's diff from equality, independently of the resource action.
// Keep the whole nested attribute opaque, including map keys and list sizes.
function resource(item: Row, providers: Record<string, Schema>) {
  const { mode, change: raw, index } = item;
  if (mode !== "managed" && mode !== "data") return unsupported();
  if (index !== undefined && !Number.isSafeInteger(index) && typeof index !== "string")
    return unsupported();
  const change = row(raw);
  if (change.replace_paths != null && !Array.isArray(change.replace_paths)) return unsupported();
  const type = label(item.type),
    provider_name = label(item.provider_name);
  const schema = (providers[provider_name] ??= Object.create(null));
  const types = (schema[mode === "managed" ? "resource_schemas" : "data_source_schemas"] ??=
    Object.create(null));
  const { block } = (types[type] ??= { block: { attributes: Object.create(null) } });
  const prior: Row = Object.assign(Object.create(null), row(change.before ?? {}));
  const next: Row = Object.assign(Object.create(null), row(change.after ?? {}));
  const unknowns: Row = Object.assign(Object.create(null), row(change.after_unknown ?? {}));
  const before: Row = Object.create(null),
    after: Row = Object.create(null);
  const mask: Row = Object.create(null),
    unknown: Row = Object.create(null);
  for (const key of new Set([
    ...Object.keys(prior),
    ...Object.keys(next),
    ...Object.keys(unknowns),
  ])) {
    const old = prior[key],
      value = next[key];
    const pending = hasUnknown(unknowns[key]);
    if (old == null && value == null && !pending) continue;
    block.attributes[label(key)] = { type: "string" };
    if (old != null) before[key] = "redacted";
    if (pending) unknown[key] = true;
    else if (value != null)
      after[key] = JSON.stringify(old) === JSON.stringify(value) ? "redacted" : "redacted change";
    if (old != null || value != null) mask[key] = true;
  }
  return {
    address: label(item.address),
    name: label(item.name),
    index,
    mode,
    type,
    provider_name,
    action_reason: optionalLabel(item.action_reason),
    previous_address: optionalLabel(item.previous_address),
    module_address: optionalLabel(item.module_address),
    deposed: optionalLabel(item.deposed),
    change: {
      actions: actions(change),
      importing: change.importing ? {} : undefined,
      replace_paths: Array.isArray(change.replace_paths)
        ? change.replace_paths.map(topLevel)
        : undefined,
      before: change.before == null ? null : before,
      after: change.after == null ? null : after,
      before_sensitive: mask,
      after_sensitive: mask,
      after_unknown: unknown,
    },
  };
}

function output(change: Row) {
  const list = actions(change);
  return {
    actions: list,
    before: change.before == null ? null : "redacted",
    after: change.after == null ? null : list[0] === "no-op" ? "redacted" : "redacted change",
    before_sensitive: true,
    after_sensitive: true,
    after_unknown: change.after_unknown === true,
  };
}

// Compare exact decimals without expanding the exponent or rounding to a
// JavaScript number. For example, 10.0 and 1e1 share the key 1e1.
function decimalKey(source: string) {
  const [mantissa, exponent = "0"] = source.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = (whole.replace("-", "") + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = BigInt(exponent) + BigInt(digits.length - end - fraction.length);
  return (whole.startsWith("-") ? "-" : "") + digits.slice(0, end) + "e" + power;
}

function startEntry(section: string) {
  const resource = section === "resource_changes" || section === "resource_drift";
  return {
    stringify: stringer({ useKeyValues: true, useNumberValues: true }),
    json: "",
    tokens: 0,
    sourceLength: 0,
    numbers: resource ? new Map<string, number>() : undefined,
  };
}

// Read at most one change at a time. Unrelated fields such as the full
// configuration or the previous state can be much larger than the display.
async function readChanges(
  body: ReadableStream<Uint8Array>,
  render: (section: string, key: string, item: Row) => number,
) {
  const seen = new Set<string>();
  // stream-json's flushable type omits the stream-chain end sentinel.
  const parse = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: 128,
    maxPackedLength,
  }) as (text: string | typeof none) => ReturnType<ReturnType<typeof jsonParser>>;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let depth = 0,
    section = "",
    key = "",
    version = "";
  let count = 0,
    budget = maxDisplay;
  // Only an object inside a selected section can start an entry. Commit
  // and release it as soon as its closing brace returns us to depth two.
  let entry: ReturnType<typeof startEntry> | undefined;
  function token(t: Token) {
    // The parser bounds partial tokens at chunk boundaries. Also check
    // completed tokens that crossed the limit within the final chunk.
    if ((t.name === "keyValue" || t.name === "numberValue") && t.value.length > maxPackedLength)
      unsupported();
    const level = depth;
    if (t.name === "startObject" || t.name === "startArray") depth++;
    if (t.name === "endObject" || t.name === "endArray") depth--;
    if (level === 0 && t.name !== "startObject") unsupported();
    if (level === 1) {
      if (t.name === "keyValue") {
        section = t.value;
        if (seen.has(section)) unsupported();
        seen.add(section);
      } else if (t.name === "endObject") return;
      else if (section === "format_version" && t.name === "stringChunk") {
        version += t.value;
        if (version.length > 16) unsupported();
      } else if (section === "format_version") {
        if (t.name !== "startString" && t.name !== "endString") unsupported();
      } else if (section === "errored") {
        if (t.name !== "falseValue") unsupported();
      } else if (sections.has(section) || unsupportedSections.has(section)) {
        if (t.name !== (section === "output_changes" ? "startObject" : "startArray")) unsupported();
      } else if (!metadata.has(section)) unsupported();
      return;
    }
    if (level === 2 && depth >= 2) {
      if (unsupportedSections.has(section)) unsupported();
      if (!sections.has(section)) return;
      if (section === "output_changes" && t.name === "keyValue") {
        key = t.value;
        return;
      }
      if (t.name !== "startObject") unsupported();
      entry = startEntry(section);
    }
    if (entry) {
      // Only resource attribute values are compared. Keep public instance
      // indices at depth three intact. A per-entry integer ID preserves exact
      // equality through JSON.parse, including nested arrays and maps, and
      // keeps numbers distinct from strings. Charge the original token size.
      if (entry.numbers && level >= 5 && t.name === "numberValue") {
        const exact = decimalKey(t.value);
        const id = entry.numbers.get(exact) ?? entry.numbers.size;
        entry.numbers.set(exact, id);
        const value = String(id);
        entry.sourceLength += t.value.length - value.length;
        t = { name: "numberValue", value };
      }
      const part = entry.stringify(t);
      if (part !== none) {
        entry.sourceLength += part.length;
        entry.json += part;
      }
      if (entry.sourceLength > 2 * 1024 * 1024 || ++entry.tokens > 150_000) tooLarge();
      if (depth === 2) {
        budget -= render(section, key, row(JSON.parse(entry.json)));
        if (++count > 10_000 || budget < 0) tooLarge();
        entry = undefined;
      }
    }
  }
  function feed(bytes?: Uint8Array) {
    try {
      const text = decoder.decode(bytes, { stream: !!bytes });
      const chunk = parse(text);
      if (chunk !== none) for (const item of getManyValues(chunk)) token(item);
      if (!bytes) {
        const end = parse(none);
        if (end !== none) for (const item of getManyValues(end)) token(item);
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      unsupported();
    }
  }
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value: bytes } = await reader.read();
      if (done) break;
      for (let i = 0; i < bytes.length; i += 16_384) feed(bytes.subarray(i, i + 16_384));
    }
  } finally {
    await reader.cancel();
  }
  feed();
  if (depth || !seen.has("errored") || version !== formatVersion) unsupported();
}

export async function planDisplay(body: ReadableStream<Uint8Array>, hasChanges: boolean) {
  const provider_schemas: Record<string, Schema> = Object.create(null);
  const output_changes: Row = Object.create(null);
  const resource_changes: Row[] = [],
    resource_drift: Row[] = [],
    relevant_attributes: Row[] = [];
  let changes = false,
    slots = 0;
  await readChanges(body, (section, key, item) => {
    if (section === "output_changes") {
      if (Object.hasOwn(output_changes, key)) unsupported();
      const projection = output(item);
      changes ||= projection.actions[0] !== "no-op";
      output_changes[label(key)] = projection;
      return key.length + JSON.stringify(projection).length;
    }
    if (section === "relevant_attributes") {
      const projection = { resource: label(item.resource), attribute: topLevel(item.attribute) };
      relevant_attributes.push(projection);
      return JSON.stringify(projection).length;
    }
    const destination = section === "resource_changes" ? resource_changes : resource_drift;
    const projection = resource(item, provider_schemas);
    slots +=
      Object.keys(projection.change.after_sensitive).length +
      Object.keys(projection.change.after_unknown).length;
    if (slots > 65_536) tooLarge();
    changes ||=
      projection.change.actions[0] !== "no-op" ||
      !!projection.previous_address ||
      !!projection.change.importing;
    destination.push(projection);
    return JSON.stringify(projection).length;
  });
  if (hasChanges && !changes) unsupported();
  const result = JSON.stringify({
    plan_format_version: formatVersion,
    provider_format_version: "1.0",
    provider_schemas,
    output_changes,
    resource_changes,
    resource_drift,
    relevant_attributes,
  });
  if (result.length > maxDisplay) tooLarge();
  return result;
}

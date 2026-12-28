import { setImmediate } from "node:timers/promises";

type Row = Record<string, unknown>;
export interface Secret {
  value: string;
  hcl: boolean;
}

// A shared piece of this length is masked, so a secret that was cut short,
// wrapped over lines or encoded together with other text stays hidden.
const piece = 8;
const limit = 8 * 1024 * 1024;
// Node 24 exposes the original token to the JSON reviver. Terraform numbers
// can exceed JS precision. Preserve their spelling for matching and display.
export function parseValues(json: string) {
  return JSON.parse(json, (_, value: unknown, context?: { source?: string }) =>
    typeof value === "number" ? (context?.source ?? String(value)) : value,
  );
}

const mark = "[sensitive]";

// Collect both string and numeric HCL literals. A heredoc may have no
// quotes, so keep its text as well.
function parts({ value, hcl }: Secret) {
  if (!hcl) return [value];
  const literals = [
    ...value.matchAll(/"(?:[^"\\]|\\.)*"|(?<![\w.-])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.-])/g),
  ].flatMap(([text]) => {
    if (!text.startsWith('"')) return [text, String(Number(text))];
    const literal = text.replace(/([$%])\1\{/g, "$1{");
    try {
      return String(JSON.parse(literal));
    } catch {
      return literal.slice(1, -1);
    }
  });
  return literals.length && !value.includes("<<") ? literals : [...literals, value.trim()];
}

// Logs rarely quote a secret as it was entered. Connection strings, request
// URLs and echoed JSON each write it in their own way.
function* spellings(value: string) {
  yield value;
  const json = JSON.stringify(value).slice(1, -1);
  yield json;
  // Terraform's human plan uses Go string escapes for control characters.
  yield json.replace(/\\u00([01][\da-f])/g, (_, byte) =>
    byte === "07" ? "\\a" : byte === "0b" ? "\\v" : "\\x" + byte,
  );
  yield value.replaceAll("\x02", "").replaceAll("\x03", "");
  yield json.replace(/[$%]\{/g, (prefix) => prefix[0] + prefix);
  yield JSON.stringify(json).slice(1, -1);
  // Go writes these three characters as escapes in JSON.
  yield json.replace(/[<>&]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const bytes = Buffer.from(value);
  const url = [...bytes].map((byte) => {
    const c = String.fromCharCode(byte);
    return /[\w.~-]/.test(c) ? c : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  });
  yield url.join("");
  yield url.join("").replaceAll("%20", "+");
  yield url.map((c) => (c.length === 3 ? c.toLowerCase() : c)).join("");
  // User names, paths and queries leave different characters unescaped.
  for (const plain of ["$&+=", "$&+=:@", "$&+,/:;=?@", "!'()*"])
    yield url
      .map((c) => {
        const raw = c.length === 3 ? String.fromCharCode(parseInt(c.slice(1), 16)) : "";
        return raw && plain.includes(raw) ? raw : c;
      })
      .join("");
  yield bytes.toString("hex");
  yield bytes.toString("hex").toUpperCase();
  // Include the complete encoding for short credentials. Partial Base64
  // fragments shorter than a piece can match ordinary words.
  yield bytes.toString("base64");
  yield bytes.toString("base64url");
  if (bytes.length < 6) return;
  // The text before a secret decides which of three Base64 forms it takes.
  // Leave out the characters at each end that also encode its neighbors.
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes])
      .toString("base64")
      .replace(/=+$/, "")
      .slice(shift && shift + 1, -1);
    if (encoded.length < piece) continue;
    yield encoded;
    yield encoded.replaceAll("+", "-").replaceAll("/", "_");
  }
}

// Index pieces of the secrets once, then scan the output. A long plan needs
// only one byte per character for overlapping matches, not a map of positions.
// Exceeding a bound withholds the text, never a partially masked result.
export async function mask(texts: string[], secrets: Iterable<Secret>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (texts.length > 65536 || texts.reduce((n, text) => n + text.length, 0) > limit)
    throw new Error("Too much log text");
  const values = new Set<string>();
  let size = 0;
  for (const secret of secrets) {
    size += secret.value.length;
    if (size > limit || secret.value.length > 256 * 1024) throw new Error("Too many secrets");
    for (const value of parts(secret)) {
      if (!value) continue;
      values.add(value);
      // show can expand a sensitive JSON string into jsonencode({...}).
      // Collect even short values which no longer have the original punctuation.
      if (/^\s*[[{]/.test(value)) {
        let parsed: unknown;
        try {
          parsed = parseValues(value);
        } catch {
          // Ordinary text can start with a bracket.
        }
        collect(parsed, values);
      }
      // Terraform adds indentation to heredocs and other multiline values.
      if (value.includes("\n"))
        for (const line of value.split("\n")) if (line.trim()) values.add(line.trim());
      if (values.size > 65536) throw new Error("Too many secret values");
    }
  }
  const patterns = new Map<number, Set<string>>();
  let total = 0;
  let work = 0;
  for (const value of values) {
    for (const spelling of new Set(spellings(value))) {
      const length = Math.min(piece, spelling.length);
      if (!length) continue;
      let group = patterns.get(length);
      if (!group) patterns.set(length, (group = new Set()));
      total += spelling.length;
      if (total > 64 * 1024 * 1024) throw new Error("Too many secret spellings");
      for (let at = 0; at + length <= spelling.length; at++) {
        group.add(spelling.slice(at, at + length));
        if (group.size > 1024 * 1024) throw new Error("Too many secret fragments");
      }
      work += spelling.length;
      if (work > 1024 * 1024) {
        work = 0;
        await setImmediate(undefined, { signal });
      }
    }
  }

  const masked: string[] = [];
  let remaining = limit;
  for (const text of texts) {
    const hidden = new Uint8Array(text.length);
    for (const [length, group] of patterns) {
      for (let at = 0; at + length <= text.length; at++) {
        if (++work > 1024 * 1024) {
          work = 0;
          await setImmediate(undefined, { signal });
        }
        const part = text.slice(at, at + length);
        if (!group.has(part)) continue;
        // Avoid turning every 'a' or '1' in a plan into a redaction. Match
        // tiny words as tokens, and short PINs separately from longer numbers.
        if (length < piece) {
          const adjacent = /^\d+$/.test(part) ? /\d/ : length < 4 ? /[\p{L}\p{N}_]/u : null;
          if (
            adjacent &&
            (adjacent.test(text.charAt(at - 1)) || adjacent.test(text.charAt(at + length)))
          )
            continue;
        }
        hidden.fill(1, at, at + length);
      }
    }
    let output = "";
    for (let at = 0; at < text.length;) {
      const start = at;
      const covered = hidden[at];
      while (at < text.length && hidden[at] === covered) at++;
      output += covered ? mark : text.slice(start, at);
      if (output.length > remaining) throw new Error("Too much masked text");
    }
    remaining -= output.length;
    masked.push(output);
  }
  return masked;
}

function row(value: unknown): Row {
  return typeof value === "object" && value !== null ? (value as Row) : {};
}

function list(value: unknown) {
  return Array.isArray(value) ? value.map(row) : [];
}

function collect(value: unknown, found: Set<string>) {
  if (value == null) return;
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key && !Array.isArray(value)) found.add(key);
      collect(item, found);
    }
  } else if (value !== "") found.add(String(value));
}

// Read what Terraform marks as sensitive from terraform show -json, for a
// state, a saved plan or the plan that Terraform saves when planning fails.
export function sensitiveValues(document: unknown, protectedInputs = new Set<string>()) {
  const found = new Set<string>();
  const all = (value: unknown) => collect(value, found);
  const marked = (value: unknown, marks: unknown) => {
    if (marks === true) all(value);
    else for (const key of Object.keys(row(marks))) marked(row(value)[key], row(marks)[key]);
  };
  const module = (value: Row) => {
    for (const { values, sensitive_values } of list(value.resources))
      marked(values, sensitive_values);
    list(value.child_modules).forEach(module);
  };
  const values = (value: Row) => {
    module(row(value.root_module));
    for (const output of Object.values(row(value.outputs)).map(row))
      if (output.sensitive) all(output.value);
  };
  const root = row(document);
  values(row(root.values));
  values(row(root.planned_values));
  values(row(row(root.prior_state).values));
  // A value from a file in the configuration can reach only a provider block.
  const declared = row(row(row(root.configuration).root_module).variables);
  for (const [name, variable] of Object.entries(declared))
    if (row(variable).sensitive || protectedInputs.has(name))
      all(row(row(root.variables)[name]).value);
  const changes = [
    ...[...list(root.resource_changes), ...list(root.resource_drift)].map(({ change }) => change),
    ...Object.values(row(root.output_changes)),
  ].map(row);
  for (const change of changes) {
    marked(change.before, change.before_sensitive);
    marked(change.after, change.after_sensitive);
  }
  return [...found].map((value) => ({ value, hcl: false }));
}

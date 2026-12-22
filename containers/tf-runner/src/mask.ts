import { setImmediate } from "node:timers/promises";

type Row = Record<string, unknown>;
export interface Secret {
  value: string;
  hcl: boolean;
}

// A shared piece of this length is masked, so a secret that was cut short,
// wrapped over lines or encoded together with other text stays hidden.
const piece = 8;
// Shorter values are ordinary words and numbers. Masking them hides the error
// and protects nothing.
const shortest = 4;
const words = new Set(["true", "false", "null"]);
const limit = 8 * 1024 * 1024;
const mark = "[sensitive]";

// Quoted strings are the values in an HCL expression. The attribute names
// around them are not secret. A heredoc has no quotes, so keep its text.
function parts({ value, hcl }: Secret) {
  if (!hcl) return [value];
  const quoted = [...value.matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([text]) => {
    const literal = text.replace(/([$%])\1\{/g, "$1{");
    try {
      return String(JSON.parse(literal));
    } catch {
      return literal.slice(1, -1);
    }
  });
  return quoted.length && !value.includes("<<") ? quoted : [...quoted, value.trim()];
}

// Errors rarely quote a secret as it was entered. Connection strings, request
// URLs and echoed JSON each write it in their own way.
function* spellings(value: string) {
  yield value;
  const json = JSON.stringify(value).slice(1, -1);
  yield json;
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
  // The text before a secret decides which of three Base64 forms it takes.
  // Leave out the characters at each end that also encode its neighbors.
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes])
      .toString("base64")
      .replace(/=+$/, "")
      .slice(shift && shift + 1, -1);
    yield encoded;
    yield encoded.replaceAll("+", "-").replaceAll("/", "_");
  }
}

// Mask every text with the same secrets. Index the short texts, not the
// secrets, which can hold many megabytes.
export async function mask(texts: string[], secrets: Iterable<Secret>) {
  const values = new Set<string>();
  let size = 0;
  for (const secret of secrets)
    for (const value of parts(secret)) {
      if (value.length < shortest || words.has(value) || values.has(value)) continue;
      size += value.length;
      if (size > limit) throw new Error("Too many secrets");
      values.add(value);
    }
  const hidden = texts.map((text) => new Uint8Array(text.length));
  const places = new Map<string, [number, number][]>();
  texts.forEach((text, index) => {
    for (let at = 0; at + piece <= text.length; at++) {
      const key = text.slice(at, at + piece);
      const found = places.get(key);
      if (found) found.push([index, at]);
      else places.set(key, [[index, at]]);
    }
  });
  let work = 0;
  for (const value of values) {
    for (const spelling of new Set(spellings(value))) {
      for (let at = 0; at + piece <= spelling.length; at++) {
        const key = spelling.slice(at, at + piece);
        for (const [index, start] of places.get(key) ?? [])
          hidden[index].fill(1, start, start + piece);
        // One match hides every place, so the next secret need not repeat it.
        places.delete(key);
      }
      work += spelling.length;
    }
    if (value.length < piece)
      texts.forEach((text, index) => {
        for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1))
          if (
            !/[\p{L}\p{N}_]$/u.test(text.slice(0, at)) &&
            !/^[\p{L}\p{N}_]/u.test(text.slice(at + value.length))
          )
            hidden[index].fill(1, at, at + value.length);
      });
    // The daemon must keep answering while it works through a large state.
    if (work > 1024 * 1024) {
      work = 0;
      await setImmediate();
    }
  }
  return texts.map((text, index) => {
    let output = "";
    for (let at = 0; at < text.length;) {
      const start = at;
      const covered = hidden[index][at];
      while (at < text.length && hidden[index][at] === covered) at++;
      output += covered ? mark : text.slice(start, at);
    }
    return output;
  });
}

function row(value: unknown): Row {
  return typeof value === "object" && value !== null ? (value as Row) : {};
}

function list(value: unknown) {
  return Array.isArray(value) ? value.map(row) : [];
}

// Read what Terraform marks as sensitive from terraform show -json, for a
// state, a saved plan or the plan that Terraform saves when planning fails.
export function sensitiveValues(document: unknown) {
  const found = new Set<string>();
  const all = (value: unknown) => {
    if (typeof value === "string" || typeof value === "number") found.add(String(value));
    else if (typeof value === "object" && value !== null) Object.values(value).forEach(all);
  };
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
    if (row(variable).sensitive) all(row(row(root.variables)[name]).value);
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

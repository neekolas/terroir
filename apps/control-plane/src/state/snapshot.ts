import { fail, type Principal, type Row, type Env } from "../platform";
import { getObject, putObject } from "../artifacts";

export interface StateHead {
  id: string;
  workspaceId: string;
  serial: number;
  lineage: string;
  resourceCount: number;
  outputsCount: number;
  terraformVersion: string;
  createdAt: string;
  size: number;
  md5: string;
  sha256: string;
  key: string;
  previousId: string | null;
  sequence: number;
  runId: string | null;
  receiptId: string | null;
  actor: Principal;
  failure: string | null;
  outputsMatch: boolean;
  maxSerial: number;
}
export type Evidence = Pick<
  StateHead,
  | "serial"
  | "lineage"
  | "size"
  | "md5"
  | "sha256"
  | "outputsCount"
  | "resourceCount"
  | "terraformVersion"
> & { outputsHash: string };
export interface Ticket {
  id: string;
  workspaceId: string;
  actor: Principal;
  generation: string;
  expectedHeadId: string | null;
  expires: number;
  runId: string | null;
  receiptId: string | null;
  force: boolean;
  maintenance: boolean;
  serial: number | null;
  lineage: string | null;
  md5: string | null;
  outputsHash: string | null;
  writing?: Evidence;
  recoveryOnly?: boolean;
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder("utf-8", { fatal: true });
export const rawKey = (ws: string, id: string) => `state/${ws}/${id}/terraform.tfstate`;
export const indexKey = (ws: string, staged: boolean, n: number) =>
  `state/${ws}/${staged ? "refused" : "history"}/${n}.json`;
export const metadataKey = (ws: string, id: string) => `state/${ws}/${id}/metadata.json`;
export const auxiliaryKey = (ws: string, id: string) => `state/${ws}/${id}/show.json`;

export function stateWorkspace(id: string) {
  const match = /^sv-(ws-[a-zA-Z0-9_-]{1,100})-[1-9A-HJ-NP-Za-km-z]{16}$/.exec(id);
  return match?.[1] ?? fail(404, "State version not found");
}

export async function fetchMetadata(env: Env, key: string): Promise<StateHead | null> {
  const data = await getObject(env, env.STATE_BUCKET, key);
  return data ? JSON.parse(decoder.decode(data)) : null;
}

export function saveJson(env: Env, key: string, value: unknown) {
  return putObject(env, env.STATE_BUCKET, key, encoder.encode(JSON.stringify(value)));
}

export function asRow(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(422, "Expected a JSON object");
  return value as Row;
}
export function parse(bytes: Uint8Array) {
  try {
    return asRow(JSON.parse(decoder.decode(bytes)));
  } catch {
    fail(422, "Invalid JSON document");
  }
}

export async function digest(data: Uint8Array, algorithm = "SHA-256") {
  const bytes = await crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (v === null || Array.isArray(v) || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}
export function outputs(state: Row) {
  return Object.entries(asRow(state.outputs ?? {})).map(([name, raw]) => {
    const entry = asRow(raw);
    const { value, type, sensitive = false } = entry;
    if (
      value === undefined ||
      typeof sensitive !== "boolean" ||
      (typeof type !== "string" && !Array.isArray(type))
    )
      fail(422, "Invalid output");
    return { name, value, type, sensitive };
  });
}
export function outputDigest(raw: Row) {
  return digest(encoder.encode(canonical(outputs(raw).sort((a, b) => (a.name < b.name ? -1 : 1)))));
}

export async function inspect(bytes: Uint8Array): Promise<Evidence> {
  const raw = parse(bytes);
  const {
    version,
    serial,
    lineage,
    resources = [],
    terraform_version: terraformVersion = "",
  } = raw;
  if (
    version !== 4 ||
    !Number.isSafeInteger(serial) ||
    typeof serial !== "number" ||
    serial < 0 ||
    typeof lineage !== "string" ||
    !lineage ||
    lineage.length > 256 ||
    typeof terraformVersion !== "string" ||
    terraformVersion.length > 128 ||
    !Array.isArray(resources)
  )
    fail(422, "Invalid Terraform v4 state");
  let resourceCount = 0;
  for (const resource of resources) {
    const { instances, mode, name, type } = asRow(resource);
    if (!Array.isArray(instances) || typeof name !== "string" || typeof type !== "string")
      fail(422, "Invalid resource");
    if (mode !== "data") resourceCount += instances.length;
  }
  return {
    serial,
    lineage,
    resourceCount,
    terraformVersion,
    outputsCount: outputs(raw).length,
    size: bytes.byteLength,
    md5: await digest(bytes, "MD5"),
    sha256: await digest(bytes),
    outputsHash: await outputDigest(raw),
  };
}

export function rejection(ticket: Ticket, bytes: Evidence, current: StateHead | null) {
  if (ticket.md5 !== null && ticket.md5 !== bytes.md5) return "State checksum mismatch";
  if (ticket.serial !== null && ticket.serial !== bytes.serial)
    return "State serial differs from declared serial";
  if (ticket.lineage !== null && ticket.lineage !== bytes.lineage)
    return "State lineage differs from declared lineage";
  if (ticket.outputsHash !== null && ticket.outputsHash !== bytes.outputsHash)
    return "Output projection differs from raw state";
  if (ticket.expires <= Date.now()) return "Upload expired";
  if (ticket.expectedHeadId !== (current?.id ?? null)) return "State head changed";
  if (current && !ticket.force) {
    if (bytes.lineage !== current.lineage) return "State lineage changed";
    if (bytes.serial <= current.serial) return "State serial must advance";
  }
  return null;
}

// Preserve all numeric lexemes, unknown fields and provider data. Mutating a
// parsed JS object and stringifying it would round arbitrary-precision numbers.
export function advance(bytes: Uint8Array, serial: number) {
  if (!Number.isSafeInteger(serial)) fail(422, "Serial overflow");
  const text = decoder.decode(bytes);
  let depth = 0;
  let index = -1;
  let end = -1;
  for (let i = 0; i < text.length; i++) {
    const token = text[i];
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (token === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
      if (depth !== 1 || JSON.parse(text.slice(start, i + 1)) !== "serial") continue;
      const next = i + 1;
      const match = /^\s*:\s*(\d+)(?=\s*[,}])/.exec(text.slice(next));
      if (!match) continue;
      if (index !== -1) fail(422, "Duplicate serial");
      end = next + match[0].length;
      index = end - match[1].length;
    }
  }
  if (index < 0) fail(422, "Invalid serial");
  return encoder.encode(text.slice(0, index) + String(serial) + text.slice(end));
}

function resources(raw: Row) {
  const entries = new Map<string, string>();
  for (const resource of (raw.resources ?? []) as Row[]) {
    const address = [
      resource.module,
      resource.mode === "data" ? "data" : null,
      resource.type,
      resource.name,
    ]
      .filter(Boolean)
      .join(".");
    entries.set(address, canonical(resource));
  }
  return entries;
}
export function redactedDiff(left: Row, right: Row) {
  const a = resources(left),
    b = resources(right);
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k)),
  };
}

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
  outputsHash?: string;
  containsSensitive?: boolean;
  projectionTooLarge?: boolean;
  diagnosticOnly?: boolean;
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
  | "outputsHash"
  | "containsSensitive"
  | "projectionTooLarge"
  | "diagnosticOnly"
>;
interface ReservationFields {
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
  adoptReceiptId?: string | null;
  serial: number | null;
  lineage: string | null;
  md5: string | null;
  outputsHash: string | null;
  recoveryOnly?: boolean;
}

// Only these two states are eligible for an upload. Cancellation removes a
// pending ticket; a write terminates by atomically replacing the ticket with
// its committed/refused outbox entry or an irrevocable abort marker.
export type WritingTicket = ReservationFields & { state: "writing"; writing: Evidence };
export type Ticket = WritingTicket | (ReservationFields & { state: "pending"; writing?: never });

export const encoder = new TextEncoder();
export const decoder = new TextDecoder("utf-8", { fatal: true });
export const rawKey = (ws: string, id: string) => `state/${ws}/${id}/terraform.tfstate`;
export const indexKey = (ws: string, staged: boolean, n: number) =>
  `state/${ws}/${staged ? "refused" : "history"}/${n}.json`;
export const metadataKey = (ws: string, id: string) => `state/${ws}/${id}/metadata.json`;
export const outputKey = (ws: string, id: string) => `state/${ws}/${id}/outputs.json`;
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

export function rejection(ticket: Ticket, bytes: Evidence, current: StateHead | null) {
  if (bytes.diagnosticOnly || bytes.projectionTooLarge)
    return "Diagnostic state cannot be committed";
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

export function redactedDiff(a: Map<string, string>, b: Map<string, string>) {
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k)),
  };
}

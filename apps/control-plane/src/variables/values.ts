import { dashboard, requireEditable } from "../ownership";
import { sealSecret } from "../artifacts";
import { fail, id, workspace, type Env, type Row, type Ctx } from "../platform";
import type { Versioned } from "../records";
import { boolAttr, stringAttr } from "./json";

export interface ResolvedVariable {
  key: string;
  category: "terraform" | "env";
  value: string;
  hcl: boolean;
  sensitive: boolean;
}

export interface StoredVariable extends Omit<ResolvedVariable, "value"> {
  id: string;
  versionId: string;
  managed?: boolean;
  description: string;
  plaintext: string | null;
  ciphertext: string | null;
}

export function variableSet(env: Env, setId: string) {
  return env.VARIABLE_SETS.getByName("varset:" + setId);
}

function actor(env: Env, parent: string) {
  return parent.startsWith("ws-") ? workspace(env, parent) : variableSet(env, parent);
}

export async function readVariables(env: Env, parent: string) {
  const record: Versioned<StoredVariable[]> = await actor(env, parent).readRecord("variables");
  if (record.version > 0 && record.value === null) fail(404, "Variable set not found");
  return { version: record.version, variables: record.value ?? [] };
}

export async function workspaceVariableRefs(env: Env, workspaceId: string) {
  return (await readVariables(env, workspaceId)).variables.map(({ id }) => ({ type: "vars", id }));
}

export function variableResource(parent: string, v: StoredVariable, provenance?: Row) {
  const { id, key, description, category, hcl, sensitive, versionId } = v;
  const relationships = parent.startsWith("ws-")
    ? { configurable: { data: { type: "workspaces", id: parent } } }
    : { varset: { data: { type: "varsets", id: parent } } };
  return {
    type: "vars",
    id,
    attributes: {
      key,
      description,
      category,
      hcl,
      sensitive,
      "version-id": versionId,
      "iac-managed": !!v.managed,
      value: sensitive ? null : v.plaintext,
      ...provenance,
    },
    relationships,
  };
}

export function context(parent: string, variableId: string) {
  return (parent.startsWith("ws-") ? "var" : "varset-var") + ":" + parent + ":" + variableId;
}

async function patch(
  env: Env,
  parent: string,
  attrs: Row,
  existing?: StoredVariable,
): Promise<StoredVariable> {
  const key = stringAttr(attrs, "key", existing?.key ?? "", 128);
  const category = attrs.category === undefined ? existing?.category : attrs.category;
  if (!key.trim() || /[\r\n=]/.test(key)) fail(422, "Invalid variable key");
  if (category !== "terraform" && category !== "env")
    fail(422, "Expected terraform or env category");
  const description = stringAttr(attrs, "description", existing?.description ?? "", 512);
  const hcl = boolAttr(attrs, "hcl", existing?.hcl ?? false);
  if (hcl && category === "env") fail(422, "HCL is only supported for Terraform variables");
  const sensitive = boolAttr(attrs, "sensitive", existing?.sensitive ?? false);
  const variableId = existing?.id ?? id("var");
  const value = stringAttr(attrs, "value", existing?.plaintext ?? "", 256 * 1024);
  if (new TextEncoder().encode(value).length > 256 * 1024)
    fail(422, "Variable value exceeds 256 KiB");
  const preserve = existing?.sensitive && attrs.value === undefined;
  if (preserve && !sensitive) fail(422, "Supply a new value to remove sensitivity");
  // The key, category and HCL setting decide where Terraform puts a value.
  // Whoever changes them must know the secret, not only hold write access.
  if (preserve && (key !== existing.key || category !== existing.category || hcl !== existing.hcl))
    fail(
      422,
      "Supply a new value to change the key, category or HCL setting of a sensitive variable",
    );
  const ciphertext = preserve
    ? existing.ciphertext
    : sensitive
      ? await sealSecret(env, context(parent, variableId), value)
      : null;
  return {
    id: variableId,
    versionId: id("varver"),
    key,
    category,
    description,
    hcl,
    sensitive,
    plaintext: sensitive ? null : value,
    ciphertext,
  };
}

// Concurrent provider resources often target the same collection. Recompute
// omitted fields on each CAS retry so independent writes never overwrite them.
export async function changeVariable(
  c: Ctx,
  parent: string,
  variableId: string | undefined,
  attrs: Row | null,
  authorizeEnvironment: () => Promise<void>,
) {
  const env = c.env;
  for (let attempt = 0; attempt < 16; attempt++) {
    const { version, variables } = await readVariables(env, parent);
    const existing = variables.find((v) => v.id === variableId);
    if ((variableId || attrs === null) && !existing) fail(404, "Variable not found");
    requireEditable(c, existing?.managed);
    const next = attrs ? await patch(env, parent, attrs, existing) : null;
    // Removing one can also expose the value of a variable set.
    if (next?.category === "env" || existing?.category === "env") await authorizeEnvironment();
    if (next) next.managed = !dashboard(c);
    if (
      next &&
      variables.some(
        (v) => v.id !== variableId && v.category === next.category && v.key === next.key,
      )
    )
      fail(422, "Variable key already exists in this category");
    if (!next) variables.splice(variables.indexOf(existing!), 1);
    else if (existing) variables[variables.indexOf(existing)] = next;
    else variables.push(next);
    if (new TextEncoder().encode(JSON.stringify(variables)).length > 900 * 1024)
      fail(422, "Variable collection is too large");
    if (await actor(env, parent).compareAndSet("variables", version, variables)) return next;
  }
  fail(409, "Concurrent variable edits. Retry the request.");
}

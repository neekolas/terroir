import { openSecret } from "../artifacts";
import { fail, type Env } from "../platform";
import { context, readVariables, type StoredVariable, type ResolvedVariable } from "./values";

interface Source {
  id: string;
  name: string;
  scope: "global" | "project" | "workspace-set" | "workspace";
  priority: number;
  projectOwned: number;
  projectId: string;
  revision: string | null;
}

interface Candidate {
  variable: StoredVariable;
  source: Source;
}

// Narrower assignments and project owners normally win. Priority sets
// reverse the order and outrank even per-run CLI arguments.
function rank(source: Source) {
  if (source.scope === "workspace") return 6;
  const specificity = source.scope === "global" ? 0 : source.scope === "project" ? 1 : 2;
  const order = source.projectOwned * 2 + specificity;
  return source.priority ? order : 11 - order;
}

async function snapshot(env: Env, workspaceId: string) {
  // One primary statement resolves project ownership, explicit attachments
  // and set revisions. SQLite's binary name order breaks ties by UTF-8.
  const { results } = await env.DB.withSession("first-primary")
    .prepare(`
    WITH ws AS (SELECT id, name, project_id, bootstrap FROM workspaces WHERE id = ? AND delete_token IS NULL)
    SELECT id, name, 'workspace' AS scope, 0 AS priority, 0 AS projectOwned,
      project_id AS projectId, NULL AS revision FROM ws
    UNION ALL
    SELECT s.id, s.name, CASE
      WHEN s.global THEN 'global'
      WHEN p.target_id IS NOT NULL AND (s.priority OR w.target_id IS NULL) THEN 'project'
      ELSE 'workspace-set' END,
      s.priority, s.parent_project_id IS NOT NULL, ws.project_id, s.revision
    FROM ws JOIN variable_sets s
      ON (s.parent_project_id IS NULL OR (NOT ws.bootstrap AND s.parent_project_id = ws.project_id))
    -- Bootstrap can only inherit owner-managed global or directly assigned sets.
    LEFT JOIN variable_set_projects p ON NOT ws.bootstrap AND p.set_id=s.id AND p.target_id=ws.project_id
    LEFT JOIN variable_set_workspaces w ON w.set_id=s.id AND w.target_id=ws.id
    WHERE s.global OR p.target_id IS NOT NULL OR w.target_id IS NOT NULL
    ORDER BY name, id
  `)
    .bind(workspaceId)
    .all<Source>();
  if (!results.length) fail(404, "Workspace not found");
  const { projectId } = results[0];
  const pins = [];
  const winners = new Map<string, Candidate>();
  let size = 0;
  for (const source of results.sort((a, b) => rank(a) - rank(b))) {
    const { version, variables } = await readVariables(env, source.id);
    pins.push([source.id, source.scope, source.revision ?? projectId, version]);
    for (const variable of variables) {
      const key = variable.category + ":" + variable.key;
      if (!winners.has(key)) {
        size += new TextEncoder().encode(JSON.stringify(variable)).length;
        if (size > 4 * 1024 * 1024) fail(422, "Resolved variable collection is too large");
        winners.set(key, { variable, source });
      }
    }
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(pins)),
  );
  const revision = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return { revision, winners, projectId };
}

export async function variableRevision(env: Env, workspaceId: string) {
  return (await snapshot(env, workspaceId)).revision;
}

export async function effectiveVariables(env: Env, workspaceId: string) {
  const { winners, projectId } = await snapshot(env, workspaceId);
  return { variables: [...winners.values()], projectId };
}

// The run owns the immutable encrypted CLI overrides. Never persist the
// result of this call in workflow history, records or a user-facing response.
export async function resolveVariables(
  env: Env,
  workspaceId: string,
  revision: string,
  overrides: readonly { key: string; value: string }[],
): Promise<ResolvedVariable[]> {
  const current = await snapshot(env, workspaceId);
  if (current.revision !== revision) fail(409, "Variables changed. A new plan is required.");
  const resolved: ResolvedVariable[] = [];
  for (const [key, value] of new Map(overrides.map((v) => [v.key, v.value]))) {
    const identity = "terraform:" + key;
    if (current.winners.get(identity)?.source.priority) continue;
    current.winners.delete(identity);
    resolved.push({ category: "terraform", key, value, hcl: true, sensitive: true });
  }
  for (const { variable: v, source } of current.winners.values()) {
    const { key, category, hcl, sensitive } = v;
    const value = sensitive
      ? await openSecret(
          env,
          context(source.id, v.id),
          v.ciphertext ?? fail(500, "Missing variable ciphertext"),
        )
      : v.plaintext;
    if (value === null) fail(500, "Missing variable value");
    resolved.push({ key, category, hcl, sensitive, value });
  }
  return resolved;
}

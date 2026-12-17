export const scopes = ["read", "plan", "queue", "apply"] as const;
export type Scope = (typeof scopes)[number];
export interface Policy {
  id: string;
  revision: string;
  name: string;
  enabled: boolean;
  workspace_id: string | null;
  project_id: string | null;
  repository_pattern: string;
  repository_id: string;
  repository_owner_id: string;
  workflow_ref_pattern: string;
  ref_pattern: string;
  environment: string | null;
  events: string[];
  max_permission: Scope;
  token_ttl_seconds: number;
}

export interface Target {
  id: string;
  project_id: string;
  bootstrap: number;
}
export type Claims = Record<string, unknown>;
export const events = [
  "push",
  "workflow_dispatch",
  "schedule",
  "pull_request",
  "pull_request_target",
  "merge_group",
];

// Only '*' is special. No regular expressions derived from claims or policy.
function matches(pattern: string, value: string) {
  const parts = pattern.split("*");
  if (parts.length === 1) return value === pattern;
  if (!value.startsWith(parts[0])) return false;
  let cursor = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const next = value.indexOf(part, cursor);
    if (next === -1) return false;
    cursor = next + part.length;
  }
  return value.slice(cursor).endsWith(parts.at(-1)!);
}

function mismatch(rule: Policy, target: Target, c: Claims) {
  if (!rule.enabled) return "disabled";
  if (
    (rule.workspace_id && rule.workspace_id !== target.id) ||
    (rule.project_id && rule.project_id !== target.project_id)
  )
    return "scope";
  if (!rule.events.includes(String(c.event_name))) return "event";
  if (
    c.repository_id !== rule.repository_id ||
    c.repository_owner_id !== rule.repository_owner_id ||
    !matches(rule.repository_pattern, String(c.repository))
  )
    return "repository";
  if (!matches(rule.workflow_ref_pattern, String(c.job_workflow_ref ?? c.workflow_ref)))
    return "workflow";
  if (!matches(rule.ref_pattern, String(c.ref))) return "ref";
  if (rule.environment && rule.environment !== c.environment) return "environment";
  return null;
}
function specificity(p: Policy) {
  return (
    (p.workspace_id ? 8 : 0) +
    (p.environment ? 4 : 0) +
    (p.workflow_ref_pattern.includes("*") ? 0 : 2) +
    (p.ref_pattern.includes("*") ? 0 : 1)
  );
}
export function evaluateGitHubOidcTrust(
  rules: Policy[],
  target: Target,
  c: Claims,
  permission: Scope,
  ttl: number,
) {
  const diagnostics = rules.map((rule) => ({
    rule_id: rule.id,
    mismatch: mismatch(rule, target, c),
  }));
  const denied = (reason: string) => ({ matched: false as const, reason, diagnostics });
  const required = [
    "sub",
    "repository",
    "repository_id",
    "repository_owner_id",
    "workflow_ref",
    "ref",
    "event_name",
  ];
  if (
    !required.every((k) => typeof c[k] === "string" && c[k].length > 0 && c[k].length <= 1024) ||
    (c.job_workflow_ref !== undefined && typeof c.job_workflow_ref !== "string") ||
    !String(c.workflow_ref).startsWith(c.repository + "/.github/workflows/")
  )
    return denied("invalid_claims");
  if (!events.includes(String(c.event_name))) return denied("unknown_event");
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 900 || !scopes.includes(permission))
    return denied("invalid_request");
  const eligible = rules
    .filter((_, i) => !diagnostics[i].mismatch)
    .sort((a, b) => specificity(b) - specificity(a));
  const winner = eligible[0];
  if (!winner) return denied("no_matching_rule");
  if (eligible[1] && specificity(winner) === specificity(eligible[1]))
    return denied("ambiguous_rules");
  const pr =
    ["pull_request", "pull_request_target", "merge_group"].includes(String(c.event_name)) ||
    /^refs\/(pull\/|heads\/gh-readonly-queue\/)/.test(String(c.ref));
  if (pr && (permission === "apply" || permission === "queue"))
    return denied("pull_request_ceiling");
  if (
    target.bootstrap &&
    (c.event_name !== "push" ||
      pr ||
      permission !== "queue" ||
      winner.max_permission !== "queue" ||
      winner.workspace_id !== target.id ||
      winner.ref_pattern.includes("*") ||
      winner.workflow_ref_pattern.includes("*"))
  )
    return denied("bootstrap_requires_push_queue");
  if (
    permission !== "read" &&
    permission !== winner.max_permission &&
    winner.max_permission !== "apply"
  )
    return denied("permission_exceeded");
  return {
    matched: true as const,
    matched_rule: winner,
    granted_permission: permission,
    effective_ttl_seconds: Math.min(ttl, winner.token_ttl_seconds),
    diagnostics,
  };
}

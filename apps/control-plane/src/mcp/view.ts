import { displayAddress, type RunStatus } from "@terroir-infra/domain";
import type { Capability } from "@terroir-infra/rbac";
import { agentObstacle, type visibility } from "../identity";
import { ApiError, fail, type Env, type Principal } from "../platform";
import { changedInputs, failureText } from "../runs";
import { related, type Call, type Resource } from "./api";

export interface Session {
  env: Env;
  agent: Principal;
  call: Call;
  visible: Awaited<ReturnType<typeof visibility>>;
}
// `text` is what Terraform or other people wrote. Everything else is a named field.
export type Answer = { value: object; text?: string; failed?: boolean };

type Who = { name: string; agent?: string };
export type RunAttributes = {
  status: RunStatus;
  message: string;
  error?: string;
  "created-at": string;
  "status-timestamps": Record<string, string>;
  "plan-only": boolean;
  "refresh-only": boolean;
  "is-destroy": boolean;
  "auto-apply": boolean;
  "target-addrs"?: string[];
  "replace-addrs"?: string[];
  "terraform-version": string;
  "trigger-reason": string;
  "started-by": Who;
  decisions: { action: string; by: Who; comment?: string }[];
  github?: Record<"repository" | "commit" | "ref" | "workflow" | "run", string>;
  "decision-deadline"?: string;
  "drifted-resource-count": number;
  "drifted-resources"?: { address: string; actions: string[] }[];
  "logs-incomplete": boolean;
  recovery: { reconciled?: boolean; retryId?: string } | null;
  "run-variables"?: true;
  permissions: { "can-apply": boolean };
  actions: { "is-cancelable": boolean; "is-discardable": boolean; "is-confirmable": boolean };
};
export type PhaseAttributes = {
  status: string;
  "resource-additions": number;
  "resource-changes": number;
  "resource-destructions": number;
  "resource-replacements": number;
  "resource-imports": number;
  "status-timestamps": { "started-at"?: string };
};
export type Run = Resource<RunAttributes>;

export const settingsUrl = (env: Env) => env.APP_ORIGIN + "/agents";
export const workspaceUrl = (env: Env, id: string) => env.APP_ORIGIN + "/workspaces/" + id;
const runUrl = (env: Env, workspaceId: string, id: string) =>
  workspaceUrl(env, workspaceId) + "/runs/" + id;

// Does not say whether the agent may see it.
export const workspaceId = (env: Env, name: string) =>
  env.DB.withSession("first-primary")
    .prepare("SELECT id FROM workspaces WHERE name=?")
    .bind(name)
    .first<string>("id");

// Rights from an identity provider group last as long as the browser sign-in.
export const renewal = ({ env, agent }: Session) =>
  `Some access of ${agent.name} ended with their sign-in to Terroir. It returns when they open ${env.APP_ORIGIN} in a browser.`;
export const unseen = (s: Session, what: "Run" | "Workspace") =>
  `${what} not found. Agents only see the workspaces that ${s.agent.name} chose at ${settingsUrl(s.env)}.` +
  (s.visible.signInEnded.size ? " " + renewal(s) : "");

const verbs = {
  "plans:read": "see planned changes",
  "variables:read": "see variables",
  plan: "start plan-only runs",
  queue: "start runs that can apply",
  apply: "approve or discard plans",
} satisfies Partial<Record<Capability, string>>;
export type Action = keyof typeof verbs;

// Says who can change it, so that the agent can tell its person.
export async function obstacle({ env, agent }: Session, action: Action, workspaceId: string) {
  const found = await agentObstacle(env, agent, action, workspaceId);
  if (!found) return null;
  return found === "policy"
    ? `${agent.name} does not let agents ${verbs[action]} in this workspace, and can change that at ${settingsUrl(env)}.`
    : `${agent.name} may not ${verbs[action]} in this workspace, so their agents may not either.`;
}
export async function need(s: Session, action: Action, workspaceId: string) {
  const reason = await obstacle(s, action, workspaceId);
  if (reason) fail(403, reason);
}

export async function readRun(s: Session, id: string) {
  const reply = await s.call<Run>(`runs/${id}?include=plan,apply,workspace`).catch((e) => {
    // Do not tell a run out of reach from one that does not exist.
    if (e instanceof ApiError && [403, 404].includes(e.status))
      throw new ApiError(e.status, unseen(s, "Run"));
    throw e;
  });
  const run = reply.data;
  return {
    id,
    run: run.attributes,
    workspaceId: run.relationships!.workspace.data!.id,
    workspace: related<{ name: string }>(reply, run, "workspace")!.attributes.name,
    plan: related<PhaseAttributes>(reply, run, "plan")?.attributes,
    apply: related<PhaseAttributes>(reply, run, "apply")?.attributes,
  };
}
export type FoundRun = Awaited<ReturnType<typeof readRun>>;

function counts(plan?: PhaseAttributes) {
  // Another status has no counts yet, or never gets any.
  if (plan?.status !== "finished") return undefined;
  return {
    add: plan["resource-additions"],
    change: plan["resource-changes"],
    destroy: plan["resource-destructions"],
    replace: plan["resource-replacements"] || undefined,
    import: plan["resource-imports"] || undefined,
  };
}
export const planning = ({ status }: Pick<RunAttributes, "status">) =>
  status === "pending" || status === "planning";

export function summary(id: string, run: RunAttributes, plan?: PhaseAttributes) {
  return {
    run: id,
    status: run.status,
    type: run["plan-only"]
      ? "plan_only"
      : run["refresh-only"]
        ? "refresh_only"
        : run["is-destroy"]
          ? "destroy"
          : "plan_and_apply",
    message: run.message,
    created_at: run["created-at"],
    started_by: run["started-by"],
    started_automatically: run["trigger-reason"] === "manual" ? undefined : run["trigger-reason"],
    commit: run.github?.commit,
    planned: counts(plan),
  };
}

async function approval(s: Session, { run, workspaceId }: FoundRun) {
  if (!run.actions["is-discardable"]) return undefined;
  const reason = !run.actions["is-confirmable"]
    ? "The plan is out of date. Start a new run."
    : run["is-destroy"]
      ? "Only a person can approve a destroy run."
      : ((await obstacle(s, "apply", workspaceId)) ?? undefined);
  return {
    waiting: true,
    expires_at: run["decision-deadline"],
    agents_may_approve: !reason && run.permissions["can-apply"],
    reason,
  };
}

// The error with the lines that Terraform printed about it.
async function failure(s: Session, { id, run, apply }: FoundRun) {
  if (run.status !== "errored") return;
  const phase = run["status-timestamps"]["confirmed-at"] ? "apply" : "plan";
  if (phase === "apply" && !apply?.["status-timestamps"]["started-at"])
    return { phase, note: "The apply never started." };
  try {
    return { phase, text: await failureText(s.env, s.agent, id, phase) };
  } catch (e) {
    const known = e instanceof ApiError;
    if (known && ![410, 503].includes(e.status)) throw e;
    if (!known) console.error("Agent could not read a log", (e as Error).name);
    return { phase, note: known ? e.message : "The log is unavailable. Try again." };
  }
}

const addresses = (list?: string[]) => (list?.length ? list.map(displayAddress) : undefined);
const failed = new Set<string>(["errored", "canceled", "force_canceled", "discarded"]);

export async function describeRun(s: Session, found: FoundRun): Promise<Answer> {
  const { id, run, workspaceId, workspace, plan } = found;
  const [waiting, error, since] = await Promise.all([
    approval(s, found),
    failure(s, found),
    changedInputs(s.env, s.agent, id).catch((e) => {
      if (e instanceof ApiError) throw e;
      console.error("Agent could not compare a run", (e as Error).name);
      return null;
    }),
  ]);
  const drifted = run["drifted-resources"];
  return {
    failed: failed.has(run.status),
    value: {
      ...summary(id, run, plan),
      workspace,
      url: runUrl(s.env, workspaceId, id),
      destroy: run["is-destroy"] || undefined,
      refresh_only: run["refresh-only"] || undefined,
      applies_automatically: run["auto-apply"] || undefined,
      targets: addresses(run["target-addrs"]),
      replaces: addresses(run["replace-addrs"]),
      // The run has its own values for some variables. They are never shown.
      has_run_variables: run["run-variables"],
      terraform_version: run["terraform-version"],
      timeline: Object.fromEntries(
        Object.entries(run["status-timestamps"])
          .filter(([key]) => key !== "plan-queueable-at")
          .sort(([, a], [, b]) => a.localeCompare(b))
          .map(([key, at]) => [key.replace(/-at$/, "").replaceAll("-", "_"), at]),
      ),
      github: run.github,
      drifted_resources: run["drifted-resource-count"]
        ? {
            total: run["drifted-resource-count"],
            first: drifted?.slice(0, 50).map((d) => displayAddress(d.address)),
          }
        : undefined,
      approval: waiting,
      decisions: run.decisions.length ? run.decisions : undefined,
      error: run.status === "errored" ? run.error : undefined,
      failed_phase: error?.phase,
      log: error?.note,
      log_incomplete: run["logs-incomplete"] || undefined,
      outcome_unknown:
        run.recovery && !run.recovery.reconciled && !run.recovery.retryId
          ? "The apply may have changed something that the state does not show. A person has to check this in Terroir before the next run that can apply."
          : undefined,
      // Shows what is new since the workspace was last applied.
      changed_since_last_apply: since ?? undefined,
    },
    text: error?.text,
  };
}

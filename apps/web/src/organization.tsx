import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Activity, RefreshCw, ShieldCheck } from "lucide-react";
import {
  api,
  body,
  matches,
  org,
  refresh,
  rel,
  text,
  useOrg,
  useRead,
  when,
  type Resource,
} from "./api";
import {
  Action,
  type ActionProps,
  Badge,
  CheckBox,
  Data,
  Field,
  Head,
  Modal,
  Panel,
  Remove,
  SearchBox,
  Select,
  Table,
  choices,
} from "./ui";

export function General() {
  const { session, projects } = useOrg();
  const path = org(session);
  const result = useRead(path);
  return (
    <>
      <Head title="General" description="Organization settings" />
      <Panel title={session.organization}>
        <Data result={result}>
          {({ data }) => (
            <>
              <dl>
                <div>
                  <dt>Bootstrap</dt>
                  <dd>{session.bootstrap === "cutover" ? "Cutover" : "Local bootstrap"}</dd>
                </div>
                <div>
                  <dt>Owner</dt>
                  <dd>{data.attributes.email}</dd>
                </div>
                <div>
                  <dt>Default project</dt>
                  <dd>
                    {projects.find((p) => p.id === rel(data, "default-project"))?.attributes.name}
                  </dd>
                </div>
                <div>
                  <dt>Default execution</dt>
                  <dd>{data.attributes["default-execution-mode"]}</dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>{when(data.attributes["created-at"])}</dd>
                </div>
              </dl>
              {data.attributes.permissions?.["can-update"] && (
                <div className="line">
                  <Action
                    label="Change default execution"
                    title="Default execution"
                    submit={(f) =>
                      api(
                        path,
                        "PATCH",
                        body(
                          "organizations",
                          { "default-execution-mode": text(f, "mode") },
                          undefined,
                          data.id,
                        ),
                      )
                    }
                  >
                    <Select
                      name="mode"
                      label="Execution mode"
                      options={["remote", "local"]}
                      value={data.attributes["default-execution-mode"]}
                    />
                  </Action>
                </div>
              )}
            </>
          )}
        </Data>
      </Panel>
    </>
  );
}
export type Drift = {
  id: string;
  revision: number;
  name: string;
  enabled: boolean;
  cron: string;
  status: string;
  paused: boolean;
  failures: number;
  lastCheckedAt: string | null;
  runId: string | null;
  lastAttemptRunId: string | null;
  driftedAt: string | null;
  scheduledCron: string | null;
  autoApply: boolean;
};
function DriftEvidence({ row }: { row: Drift }) {
  const [expanded, show] = useState(false);
  const plan = useRead<{
    data: {
      attributes: {
        "drifted-resource-count"?: number;
        "drifted-resources"?: { address: string; actions: string[] }[];
      };
    };
  }>(expanded && row.runId ? "/v2/runs/" + row.runId : "");
  if (!row.runId) return null;
  return (
    <>
      <p>
        <Link to={"/workspaces/" + row.id + "/runs/" + row.runId}>Inspect drift plan</Link>
      </p>
      <details onToggle={(e) => show(e.currentTarget.open)}>
        <summary>Drifted resources</summary>
        {expanded && (
          <Data result={plan}>
            {({ data }) => {
              const changed = data.attributes["drifted-resources"];
              const count = data.attributes["drifted-resource-count"];
              return (
                <>
                  <p>Detected {when(row.driftedAt)}</p>
                  {changed?.length ? (
                    <ul>
                      {changed.map((r) => (
                        <li key={r.address}>
                          <code>{r.address}</code> · {r.actions.join(", ")}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>No resource details available.</p>
                  )}
                  {count !== undefined && count > (changed?.length ?? 0) && (
                    <p>
                      Showing {changed?.length ?? 0} of {count}.
                    </p>
                  )}
                </>
              );
            }}
          </Data>
        )}
      </details>
    </>
  );
}

function Remediation({ row }: { row: Drift }) {
  const navigate = useNavigate();
  const key = crypto.randomUUID();
  return (
    <Action
      label="Queue remediation"
      title={"Plan remediation for " + row.name + "?"}
      submit={async () => {
        const { data } = await api(
          "/v2/runs",
          "POST",
          body(
            "runs",
            {
              message: "Remediate drift",
              "auto-apply": false,
            },
            { workspace: { data: { type: "workspaces", id: row.id } } },
          ),
          { key },
        );
        await navigate({ to: "/workspaces/" + row.id + "/runs/" + data.id });
      }}
    >
      <p>
        Queue a new plan against the last committed configuration. Review and approve the plan
        before any changes can apply.
      </p>
    </Action>
  );
}

export function driftAction(
  workspace: Resource,
  navigate?: ReturnType<typeof useNavigate>,
): ActionProps | undefined {
  const { name, permissions } = workspace.attributes;
  if (
    name === "platform-bootstrap" ||
    workspace.attributes["execution-mode"] !== "remote" ||
    !permissions?.["can-queue-run"]
  )
    return;
  return {
    label: "Check now",
    title: "Check " + name + " for drift?",
    submit: async () => {
      const { runId } = await api<{ runId: string }>(
        "/drift/" + workspace.id + "/check",
        "POST",
        {},
      );
      await navigate?.({ to: "/workspaces/" + workspace.id + "/runs/" + runId });
    },
    children: <p>Queue a refresh-only plan. This check will not apply changes.</p>,
  };
}

function ScheduledRunFields({ row }: { row: Drift }) {
  const [approval, setApproval] = useState<"disabled" | "manual" | "automatic">(
    !row.scheduledCron ? "disabled" : row.autoApply ? "automatic" : "manual",
  );
  return (
    <>
      <Field
        name="scheduledCron"
        label="Scheduled run (UTC cron, blank to disable)"
        optional
        defaultValue={row.scheduledCron ?? ""}
        onChange={(e) => {
          if (!e.currentTarget.value.trim()) setApproval("disabled");
          else if (approval === "disabled") setApproval("manual");
        }}
      />
      <label className="check">
        <input
          type="checkbox"
          name="autoApply"
          disabled={approval === "disabled"}
          checked={approval === "automatic"}
          onChange={(e) => setApproval(e.currentTarget.checked ? "automatic" : "manual")}
        />
        Apply scheduled changes automatically
      </label>
    </>
  );
}

export function DriftPage() {
  const { workspaces } = useOrg();
  const result = useRead<{ workspaces: Drift[] }>("/drift");
  const paused = result.data?.workspaces.filter((s) => s.paused && s.failures >= 5) ?? [];
  const [query, change] = useState("");
  return (
    <>
      <Head
        title="Drift & schedules"
        description="Check for changes against the last committed configuration without applying them."
      />
      {paused.length > 0 && (
        <p role="alert" className="warning">
          Schedules paused after repeated failures in {paused.map((s) => s.name).join(", ")}. Check
          the last attempt, fix the cause and resume in Schedule.
        </p>
      )}
      <Panel
        title={
          <>
            <Activity />
            Workspace health
          </>
        }
        tools={<SearchBox label="Filter by name or status" value={query} change={change} />}
      >
        <Data result={result}>
          {({ workspaces: rows }) => (
            <Table
              headers={[
                "Workspace",
                "Health",
                "Schedule (UTC)",
                "Last check",
                "Failures",
                "Actions",
              ]}
            >
              {rows
                .filter((row) => matches(query, row.name, row.status))
                .map((row) => {
                  const path = "/drift/" + row.id;
                  const workspace = workspaces.find((w) => w.id === row.id);
                  const permissions = workspace?.attributes.permissions;
                  const check = workspace && driftAction(workspace);
                  const remote =
                    workspace?.attributes["execution-mode"] === "remote" &&
                    row.name !== "platform-bootstrap";
                  return (
                    <tr key={row.id}>
                      <td>
                        <Link to={"/workspaces/" + row.id} className="strong">
                          {row.name}
                        </Link>
                      </td>
                      <td>
                        <Badge status={row.status} />
                        {row.status === "drifted" && <DriftEvidence row={row} />}
                      </td>
                      <td>
                        {row.enabled ? <code>{row.cron}</code> : "Disabled"}{" "}
                        {row.paused && <Badge status="Paused" />}
                        {row.scheduledCron && (
                          <p>
                            Run · {row.scheduledCron}
                            {row.autoApply ? " · Auto-apply" : ""}
                          </p>
                        )}
                      </td>
                      <td>
                        {row.lastAttemptRunId ? (
                          <Link to={"/workspaces/" + row.id + "/runs/" + row.lastAttemptRunId}>
                            {when(row.lastCheckedAt)}
                          </Link>
                        ) : (
                          when(row.lastCheckedAt)
                        )}
                      </td>
                      <td>{row.failures}</td>
                      <td>
                        <div className="row">
                          {remote &&
                            row.status === "drifted" &&
                            permissions?.["can-queue-apply"] && <Remediation row={row} />}
                          {check && <Action {...check} />}
                          {permissions?.["can-update"] && (
                            <Action
                              label="Schedule"
                              title={"Drift schedule · " + row.name}
                              submit={(f) => {
                                const scheduledCron = text(f, "scheduledCron") || null;
                                return api(path, "PATCH", {
                                  revision: row.revision,
                                  enabled: f.has("enabled"),
                                  paused: f.has("paused"),
                                  cron: text(f, "cron"),
                                  scheduledCron,
                                  autoApply: !!scheduledCron && f.has("autoApply"),
                                });
                              }}
                            >
                              <Field
                                name="cron"
                                label="Cron expression (UTC)"
                                defaultValue={row.cron || "0 6 * * *"}
                              />
                              <CheckBox
                                name="enabled"
                                label="Enable scheduled checks"
                                checked={row.enabled}
                              />
                              <ScheduledRunFields row={row} />
                              <CheckBox
                                name="paused"
                                label="Pause schedules"
                                checked={row.paused}
                              />
                              <small>
                                Pausing affects future runs. Discard a plan waiting for approval
                                separately to release this workspace.
                              </small>
                            </Action>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
            </Table>
          )}
        </Data>
      </Panel>
    </>
  );
}
type AuditEvent = {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  details?: Record<string, unknown>;
};
const denials: Record<string, string> = {
  invalid_token: "Invalid token",
  invalid_request: "Invalid request",
  jti_replayed: "Token already used",
  invalid_claims: "Invalid claims",
  unknown_event: "Unsupported event",
  no_matching_rule: "No matching rule",
  ambiguous_rules: "Multiple matching rules",
  pull_request_ceiling: "Pull request permission limit",
  permission_exceeded: "Permission exceeds rule",
  bootstrap_requires_push_queue: "Bootstrap requires a push to queue a plan",
};
function GitHubActivity({
  events,
  rules,
  query,
}: {
  events: AuditEvent[];
  rules: Rule[];
  query: string;
}) {
  const { workspaces } = useOrg();
  const rows = events
    .map(({ id, action, target, at, details = {} }) => {
      const issued = action === "ci.oidc_exchange_succeeded";
      const denied = action === "ci.oidc_exchange_denied";
      const run = action.startsWith("run.") && details.rule ? target : null;
      if (!issued && !denied && !run) return null;
      const ws = issued ? target : details.workspaceId;
      const workspace = workspaces.find((w) => w.id === ws);
      // A deleted rule ID may have been reused since the exchange.
      const rule = rules.find((r) => r.id === details.rule && r.revision === details.ruleRevision);
      const name = rule?.name ?? String(details.rule ?? "—");
      const status = run ? action.slice(4) : issued ? "Token issued" : "Denied";
      const reason = denied
        ? (denials[String(details.failure ?? details.reason)] ?? "Trust check failed")
        : "";
      if (
        !matches(
          query,
          status.replaceAll("_", " "),
          reason,
          name,
          workspace?.attributes.name,
          target,
          details.rule,
          details.ref,
          details.repository,
          details.run_id,
          details.permission,
        )
      )
        return null;
      const ms = details.latencyMs;
      return (
        <tr key={id}>
          <td>{when(at)}</td>
          <td>
            <strong>{String(details.repository ?? "—")}</strong>
            {details.run_id ? (
              <small>
                {" "}
                #{String(details.run_id)}.{String(details.run_attempt)}
              </small>
            ) : null}
            <div>{String(details.ref ?? "")}</div>
          </td>
          <td>
            {workspace ? (
              <Link to={"/workspaces/" + workspace.id}>{workspace.attributes.name}</Link>
            ) : (
              String(ws ?? "—")
            )}
            {workspace && run && (
              <div>
                <Link
                  to={"/workspaces/" + workspace.id + "/runs/" + run}
                  title={run}
                  aria-label={run}
                >
                  <code>{run.slice(0, 12)}</code>
                </Link>
              </div>
            )}
          </td>
          <td>
            <span title={String(details.rule ?? "")}>{name}</span>
            {details.permission ? (
              <div>
                {denied && "Requested "}
                {String(details.permission)}
              </div>
            ) : null}
          </td>
          <td>
            {run ? (
              <Badge status={status} />
            ) : (
              <strong className={issued ? "good" : "bad"}>{status}</strong>
            )}
            {reason && <div>{reason}</div>}
          </td>
          <td
            title={
              run
                ? "Time since the run was queued, including approval waits"
                : "Token exchange time"
            }
          >
            {typeof ms === "number"
              ? ms < 1000
                ? ms + " ms"
                : (ms / 1000).toFixed(1) + " s"
              : "—"}
          </td>
        </tr>
      );
    })
    .filter(Boolean);
  return rows.length ? (
    <Table
      headers={["Time", "Repository / ref", "Workspace / run", "Matched rule", "Status", "Latency"]}
    >
      {rows}
    </Table>
  ) : (
    <p className="pad">No matching GitHub activity on this page.</p>
  );
}
export function Audit({ github }: { github?: Rule[] }) {
  const [history, set] = useState<string[]>([]);
  const cursor = history.at(-1);
  const [query, change] = useState("");
  const result = useRead<{ events: AuditEvent[]; next: string | null }>(
    "/audit" + (cursor ? "?before=" + encodeURIComponent(cursor) : ""),
  );
  return (
    <>
      {!github && (
        <Head title="Audit log" description="Access and activity across the organization." />
      )}
      <Panel
        title={github ? "GitHub Actions activity" : "Events"}
        tools={
          <div className="row" style={{ flexWrap: "nowrap" }}>
            <SearchBox label="Filter this page" value={query} change={change} />
            {github && (
              <button
                aria-label="Refresh"
                title="Refresh activity"
                onClick={refresh}
                style={{ flexShrink: 0 }}
              >
                <RefreshCw />
              </button>
            )}
          </div>
        }
      >
        <Data result={result}>
          {({ events, next }) => {
            const shown = github
              ? events
              : events.filter((row) =>
                  matches(query, row.actor, row.action, row.target, JSON.stringify(row.details)),
                );
            return (
              <>
                {github ? (
                  <GitHubActivity events={events} rules={github} query={query} />
                ) : shown.length ? (
                  <Table headers={["Time", "Actor", "Action", "Target", "Details"]}>
                    {shown.map((row) => (
                      <tr key={row.id}>
                        <td>{when(row.at)}</td>
                        <td>
                          {typeof row.actor === "string" ? row.actor : JSON.stringify(row.actor)}
                        </td>
                        <td>
                          <code>{row.action}</code>
                        </td>
                        <td>{row.target}</td>
                        <td>
                          {row.details && (
                            <details>
                              <summary>Inspect</summary>
                              <pre>{JSON.stringify(row.details, null, 2)}</pre>
                            </details>
                          )}
                        </td>
                      </tr>
                    ))}
                  </Table>
                ) : (
                  <p className="pad">No matching events on this page.</p>
                )}
                <footer className="row">
                  <button disabled={!cursor} onClick={() => set(history.slice(0, -1))}>
                    Newer
                  </button>
                  <button disabled={!next} onClick={() => next && set([...history, next])}>
                    Older
                  </button>
                </footer>
              </>
            );
          }}
        </Data>
      </Panel>
    </>
  );
}

type GatewayConfig = {
  issuer: string | null;
  digest: string | null;
  grants: {
    workspaceId: string;
    projectId: string;
    phase: string;
    audience: string;
    aws: { roleArn: string } | null;
    gcp: { provider: string; serviceAccount: string } | null;
    enabled: boolean;
    needsRevocation: boolean;
  }[];
};
export function Gateway({ workspace }: { workspace?: Resource }) {
  const { workspaces, session } = useOrg();
  const result = useRead<{ data: GatewayConfig }>(
    "/gateway" + (workspace ? "/" + workspace.id : ""),
  );
  return (
    <>
      {!workspace && (
        <Head title="OIDC" description="Short-lived credentials for Terraform plans and applies." />
      )}
      <Panel
        title={
          <>
            <ShieldCheck />
            Workload identity
          </>
        }
      >
        <Data result={result}>
          {({ data }) => (
            <>
              <dl>
                <div>
                  <dt>Issuer</dt>
                  <dd>
                    <code>{data.issuer ?? "No issuer configured"}</code>
                  </dd>
                </div>
                <div>
                  <dt>Deployed digest</dt>
                  <dd>
                    <code>{data.digest ?? "—"}</code>
                  </dd>
                </div>
              </dl>
              {data.grants.map((g) => {
                const path = "/gateway/" + g.workspaceId + "/" + g.phase;
                const revoke = g.enabled || g.needsRevocation;
                return (
                  <div key={path} className="line stack">
                    <div className="spread">
                      <strong>
                        {workspaces.find((w) => w.id === g.workspaceId)?.attributes.name ??
                          g.workspaceId}{" "}
                        · {g.phase}
                      </strong>
                      <div className="row">
                        <Badge
                          status={
                            g.needsRevocation
                              ? "Revocation required"
                              : g.enabled
                                ? "Enabled"
                                : "Disabled"
                          }
                        />
                        {session.principal.owner && (
                          <Action
                            danger={revoke}
                            label={revoke ? "Revoke" : "Verify & enable"}
                            title={g.audience}
                            confirm={revoke ? undefined : (data.digest ?? undefined)}
                            submit={() =>
                              api(
                                path + (revoke ? "" : "/" + data.digest),
                                revoke ? "DELETE" : "POST",
                              )
                            }
                          >
                            <p>
                              {revoke
                                ? "Prevent future sessions. Existing cloud credentials may remain valid until they expire."
                                : "Compare the deployed digest with your build. A successful live token exchange enables this grant."}
                            </p>
                          </Action>
                        )}
                      </div>
                    </div>
                    <code>{g.audience}</code>
                    {g.aws && <p>AWS · {g.aws.roleArn}</p>}
                    {g.gcp && (
                      <p>
                        Google Cloud · {g.gcp.provider} · {g.gcp.serviceAccount}
                      </p>
                    )}
                  </div>
                );
              })}
              {!data.grants.length && <p className="pad">No provider grants configured.</p>}
            </>
          )}
        </Data>
      </Panel>
    </>
  );
}

const rulesPath = "/github-oidc-trust-rules";
const events = [
  "push",
  "pull_request",
  "pull_request_target",
  "merge_group",
  "workflow_dispatch",
  "schedule",
];
const scopes = ["read", "plan", "queue", "apply"];
type Rule = {
  id: string;
  revision: string;
  name: string;
  workspace_id: string | null;
  project_id: string | null;
  repository_pattern: string;
  repository_id: string;
  repository_owner_id: string;
  workflow_ref_pattern: string;
  ref_pattern: string;
  environment?: string;
  events: string[];
  max_permission: string;
  token_ttl_seconds: number;
  enabled: boolean;
};
function Caller({ workspace, rule }: { workspace?: Resource; rule?: Rule }) {
  const { workspaces, projects } = useOrg();
  // A rule can constrain both IDs. Preserve either ID even if the directory is
  // still loading or the workspace has since moved out of the allowed project.
  function targets(rows: Resource[], current: string | null | undefined) {
    const options = choices(rows);
    if (current && !options.some(([id]) => id === current)) options.push([current, current]);
    return options;
  }
  const selectedWorkspace = workspace?.id ?? rule?.workspace_id ?? "";
  return (
    <Action
      title={rule ? "Edit caller" : "Allow caller"}
      label={rule ? "Edit" : "Allow caller"}
      primary={!rule}
      save="Save rule"
      submit={(f) => {
        const workspaceId = workspace?.id ?? text(f, "workspace");
        const projectId = text(f, "project");
        if (!workspaceId && !projectId) throw new Error("Select a workspace, a project, or both.");
        const payload = {
          revision: rule?.revision ?? null,
          name: text(f, "name"),
          workspace_id: workspaceId || null,
          project_id: projectId || null,
          repository_pattern: text(f, "repo"),
          repository_id: text(f, "repoId"),
          repository_owner_id: text(f, "ownerId"),
          workflow_ref_pattern: text(f, "workflow"),
          ref_pattern: text(f, "ref"),
          environment: text(f, "environment") || null,
          events: f.getAll("event"),
          max_permission: text(f, "scope"),
          token_ttl_seconds: Number(text(f, "ttl")),
          enabled: f.has("enabled"),
        };
        return api(rulesPath + "/" + (rule?.id ?? crypto.randomUUID()), "PUT", payload);
      }}
    >
      <p className="warning">
        Plan code can access secrets and state. Protect allowed branches, workflows and
        environments. A pull request can include untrusted code.
      </p>
      <Field name="name" label="Name" defaultValue={rule?.name} />
      {workspace ? (
        <p>
          Workspace · <strong>{workspace.attributes.name}</strong>
        </p>
      ) : (
        <Select
          name="workspace"
          label="Workspace"
          optional
          value={selectedWorkspace}
          options={[
            ["", "All workspaces in selected project"],
            ...targets(workspaces, selectedWorkspace),
          ]}
        />
      )}
      <Select
        name="project"
        label="Project restriction"
        optional
        value={rule?.project_id ?? ""}
        options={[["", "No project restriction"], ...targets(projects, rule?.project_id)]}
      />
      <p>
        When both are selected, the rule stops matching if the workspace moves to another project.
      </p>
      <Field
        name="repo"
        label="Repository pattern"
        placeholder="owner/repo"
        defaultValue={rule?.repository_pattern}
      />
      <div className="columns">
        <Field
          name="repoId"
          label="Repository ID"
          pattern="[0-9]+"
          defaultValue={rule?.repository_id}
        />
        <Field
          name="ownerId"
          label="Owner ID"
          pattern="[0-9]+"
          defaultValue={rule?.repository_owner_id}
        />
      </div>
      <Field
        name="workflow"
        label="Workflow ref pattern"
        placeholder="owner/repo/.github/workflows/plan.yml@refs/heads/main"
        defaultValue={rule?.workflow_ref_pattern}
      />
      <Field
        name="ref"
        label="Git ref pattern"
        placeholder="refs/heads/main"
        defaultValue={rule?.ref_pattern}
      />
      <Field name="environment" optional label="Environment" defaultValue={rule?.environment} />
      <div className="row">
        {events.map((e) => (
          <label className="check" key={e}>
            <input
              type="checkbox"
              name="event"
              value={e}
              defaultChecked={rule?.events.includes(e)}
            />
            {e}
          </label>
        ))}
      </div>
      <div className="columns">
        <Select
          name="scope"
          label="Maximum permission"
          value={rule?.max_permission}
          options={scopes}
        />
        <Field
          type="number"
          name="ttl"
          label="Lifetime in seconds"
          defaultValue={rule?.token_ttl_seconds ?? 900}
          min={60}
          max={900}
        />
      </div>
      <CheckBox name="enabled" label="Enable this rule" checked={rule?.enabled} />
    </Action>
  );
}
function Simulate({ workspace }: { workspace?: Resource }) {
  const { workspaces } = useOrg();
  const [response, set] = useState<{ matched: boolean }>();
  return (
    <>
      <Action
        label="Test claims"
        title="Test GitHub claims"
        submit={async (f) => {
          const claims = JSON.parse(text(f, "claims"));
          set(
            await api(rulesPath + "/test", "POST", {
              workspace_id: text(f, "ws"),
              requested_permission: text(f, "scope"),
              requested_ttl_seconds: 900,
              claims,
            }),
          );
        }}
      >
        <Select
          name="ws"
          label="Workspace"
          options={choices(workspace ? [workspace] : workspaces)}
        />
        <Select name="scope" label="Requested permission" options={scopes} />
        <label>
          Decoded claims (JSON)
          <textarea
            name="claims"
            rows={11}
            required
            defaultValue={JSON.stringify(
              {
                sub: "",
                repository: "",
                repository_id: "",
                repository_owner_id: "",
                workflow_ref: "",
                ref: "",
                event_name: "",
              },
              null,
              2,
            )}
          />
        </label>
        <p>
          Use decoded claims only. Never paste a signed token. This test does not issue credentials.
        </p>
      </Action>
      {response && (
        <Modal
          title={response.matched ? "Access allowed" : "Access denied"}
          close={() => set(undefined)}
        >
          <pre>{JSON.stringify(response, null, 2)}</pre>
        </Modal>
      )}
    </>
  );
}
export function GitHub({ workspace }: { workspace?: Resource }) {
  const { projects, workspaces } = useOrg();
  const rules = useRead<Rule[]>(rulesPath);
  const visible = workspace
    ? rules.data?.filter(
        (r) =>
          r.workspace_id === workspace.id ||
          (!r.workspace_id && r.project_id === rel(workspace, "project")),
      )
    : rules.data;
  return (
    <>
      {!workspace && (
        <Head
          title="GitHub Actions"
          description="Control which workflows can request workspace access."
        />
      )}
      <Panel
        title="GitHub Actions callers"
        tools={
          <>
            <Simulate workspace={workspace} />
            <Caller workspace={workspace} />
          </>
        }
      >
        <div className="pad">
          <p>Issuer · https://token.actions.githubusercontent.com</p>
          <p>Audience · {location.origin}</p>
        </div>
        <Data result={{ ...rules, data: visible }} empty="No callers allowed">
          {(rows) =>
            rows.map((r) => (
              <div key={r.id} className="line stack">
                <div className="spread">
                  <h2>
                    {r.name} <Badge status={r.enabled ? "Enabled" : "Disabled"} />
                  </h2>
                  {(!workspace || r.workspace_id === workspace.id) && (
                    <div className="row">
                      <Caller workspace={workspace} rule={r} />
                      <Remove
                        path={rulesPath + "/" + r.id}
                        name={r.name}
                        payload={{ revision: r.revision }}
                      />
                    </div>
                  )}
                </div>
                <p>
                  {r.workspace_id && (
                    <>
                      Workspace ·{" "}
                      {workspaces.find((w) => w.id === r.workspace_id)?.attributes.name ??
                        r.workspace_id}{" "}
                      ·{" "}
                    </>
                  )}
                  {r.project_id
                    ? "Project · " +
                      (projects.find((p) => p.id === r.project_id)?.attributes.name ?? r.project_id)
                    : "No project restriction"}{" "}
                  · {r.max_permission} · {r.token_ttl_seconds}s
                </p>
                <code>
                  {r.repository_pattern} · repository {r.repository_id} · owner{" "}
                  {r.repository_owner_id}
                  <br />
                  {r.workflow_ref_pattern}
                  <br />
                  {r.ref_pattern} · {r.environment || "Any environment"} · {r.events.join(", ")}
                </code>
              </div>
            ))
          }
        </Data>
      </Panel>
      {!workspace && <Audit github={rules.data ?? []} />}
    </>
  );
}

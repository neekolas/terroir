import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { api, text, useOrg, useRead, when } from "./api";
import {
  Action,
  Badge,
  CopyButton,
  Data,
  ErrorBox,
  Head,
  Panel,
  Switch,
  Table,
  useSaved,
} from "./ui";

type Level = "none" | "view" | "start" | "approve";
type Rule = { target: string; level: Level };
type Webhook = {
  id: string;
  host: string;
  agent: string;
  type: string;
  workspaceId?: string;
  skipPlanOnly?: boolean;
  state: "active" | "retrying" | "paused";
  error: string | null;
  deliveredAt: string | null;
};
type Overview = {
  webhooks: Webhook[] | null;
  address: string | null;
  enabled: boolean;
  off: boolean;
  blocked: boolean;
  rules: (Rule & { limit: Level; cascades: boolean })[];
};
type Person = {
  id: string;
  email: string;
  off: boolean;
  blocked: boolean;
  lastUsed?: string;
  rules: Rule[];
};
type Call = {
  seq: number;
  at: string;
  calls: number;
  agent: string;
  tool: string;
  runId?: string;
  host?: string;
  workspaceId?: string;
  outcome: "ok" | "refused" | "failed";
};

const levels: Record<Level, string> = {
  approve: "Approve runs",
  start: "Start runs",
  view: "View",
  none: "No access",
};
const options = Object.entries(levels)
  .reverse()
  .map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
const limits: Partial<Record<Level, string>> = {
  none: "You have no access here",
  view: "You can only view this yourself",
  start: "You can’t approve runs here yourself",
};
const rank = Object.keys(levels);
const tools: Record<string, string> = {
  connect: "Connect",
  list_workspaces: "List workspaces",
  get_workspace: "Read workspace",
  list_runs: "List runs",
  get_run: "Read run",
  get_run_changes: "Read planned changes",
  get_run_log: "Read log",
  start_run: "Start run",
  cancel_run: "Cancel run",
  approve_run: "Approve run",
  events: "Follow run events",
  webhook_added: "Add webhook",
  webhook_ended: "End webhook",
  unknown_tool: "Unknown tool",
};
const events: Record<string, string> = {
  "run.created": "Run created",
  "run.needs_approval": "Run needs approval",
  "run.failed": "Run failed",
  "run.completed": "Run completed",
  "workspace.drift_detected": "Drift found",
};
const failures: Record<string, string> = {
  connection_refused: "No connection",
  timeout: "No answer in time",
};
const toggle = (path: string) => (enabled: boolean) => api("/agents" + path, "PUT", { enabled });

// Projects first, each followed by its workspaces.
function useTargets() {
  const { projects, workspaces } = useOrg();
  const project = new Map(projects.map((p) => [p.id, p.attributes.name]));
  const names = new Map<
    string,
    { name: string; projectId?: string; project?: string; detail: string }
  >();
  for (const p of projects) {
    const count = workspaces.filter((w) => w.projectId === p.id).length;
    names.set(p.id, {
      name: p.attributes.name,
      detail: "Project, " + count + (count === 1 ? " workspace" : " workspaces"),
    });
  }
  for (const w of workspaces) {
    const parent = project.get(w.projectId);
    names.set(w.id, {
      name: w.attributes.name,
      projectId: w.projectId,
      project: parent,
      detail: parent ? "Workspace in " + parent : "Workspace",
    });
  }
  const key = (id: string) => {
    const target = names.get(id);
    return target ? [target.project ?? target.name, target.project ? "1" : "0", target.name] : [id];
  };
  const sort = (rules: Rule[]) =>
    rules.toSorted((a, b) => key(a.target).join("\n").localeCompare(key(b.target).join("\n")));
  return { names, sort };
}

function LevelSelect({ source, rule, name }: { source: unknown; rule: Rule; name: string }) {
  const { value, busy, error, change } = useSaved(source, rule.level, (level) =>
    api("/agents/rules/" + rule.target, "PUT", { level }),
  );
  return (
    <>
      <select
        aria-label={"Access to " + name}
        aria-disabled={busy}
        value={value}
        onChange={(e) => change(e.target.value as Level)}
      >
        {options}
      </select>
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

// An open dialog keeps the elements it was opened with, so the fields own their state.
function RuleFields({ rules }: { rules: Rule[] }) {
  const { projects, workspaces } = useOrg();
  const [level, set] = useState<Level>("view");
  const used = new Set(rules.map((r) => r.target));
  const groups = [
    ["Projects", projects],
    ["Workspaces", workspaces],
  ] as const;
  return (
    <>
      <label>
        Project or workspace
        <select name="target" required defaultValue="">
          <option value="" disabled>
            Select
          </option>
          {groups.map(([label, rows]) => (
            <optgroup key={label} label={label}>
              {rows
                .filter((row) => !used.has(row.id) && row.attributes.name !== "platform-bootstrap")
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.attributes.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </label>
      <label>
        Agents may
        <select name="level" value={level} onChange={(e) => set(e.target.value as Level)}>
          {options}
        </select>
      </label>
      {level === "approve" && <p className="warning">Can change real infrastructure</p>}
    </>
  );
}

function MyAgents({ data }: { data: Overview }) {
  const { names, sort } = useTargets();
  const rules = sort(data.rules) as Overview["rules"];
  return (
    <Panel
      title="My agents"
      tools={
        <>
          <Action
            label={
              <>
                <Plus />
                Add access
              </>
            }
            title="Add access"
            save="Add"
            submit={(f) =>
              api("/agents/rules/" + text(f, "target"), "PUT", { level: text(f, "level") })
            }
          >
            <RuleFields rules={rules} />
          </Action>
          <Switch
            label="My agents"
            source={data}
            on={!data.off && !data.blocked}
            disabled={data.blocked}
            save={toggle("/mine")}
          />
        </>
      }
    >
      {data.blocked && <p className="line">An admin turned your agents off.</p>}
      <Table headers={["Project or workspace", "Agents may", "Actions"]}>
        {rules.map((rule) => {
          const target = names.get(rule.target);
          const name = target?.name ?? rule.target;
          const inherited = rules.find((r) => r.target === target?.projectId);
          const separate = rules.some((r) => names.get(r.target)?.projectId === rule.target);
          const limited = rank.indexOf(rule.limit) > rank.indexOf(rule.level);
          return (
            <tr key={rule.target}>
              <td>
                <strong>{name}</strong>
                <p>{target?.detail}</p>
              </td>
              <td>
                <LevelSelect source={data} rule={rule} name={name} />
                {limited ? (
                  <p>{limits[rule.limit]}</p>
                ) : (
                  rule.level === "approve" && <p className="warn">Can change real infrastructure</p>
                )}
                {rule.cascades && (
                  <p className="warn">
                    An approved run can start runs in other workspaces that apply automatically
                  </p>
                )}
              </td>
              <td>
                <Action
                  label="Remove"
                  danger
                  title={"Remove " + name + "?"}
                  submit={() => api("/agents/rules/" + rule.target, "DELETE")}
                >
                  {inherited ? (
                    <p>
                      Agents then get the access of {target?.project}:{" "}
                      <strong>{levels[inherited.level]}</strong>
                    </p>
                  ) : (
                    rule.level !== "none" && <p>Agents lose this access.</p>
                  )}
                  {separate && <p>Workspaces with their own access keep it.</p>}
                </Action>
              </td>
            </tr>
          );
        })}
        <tr>
          <td>Everything else</td>
          <td>No access</td>
          <td />
        </tr>
      </Table>
    </Panel>
  );
}

function Webhooks({ rows }: { rows: Webhook[] }) {
  const { names } = useTargets();
  return (
    <Panel title="Webhooks">
      <Table headers={["Host", "Event", "Workspace", "Status", "Actions"]}>
        {rows.map((row) => (
          <tr key={row.id}>
            <td>
              <strong>{row.host}</strong>
              <p>{row.agent}</p>
            </td>
            <td>
              {events[row.type] ?? row.type}
              {row.skipPlanOnly && <p>Without plan-only runs</p>}
            </td>
            <td>
              {row.workspaceId ? (names.get(row.workspaceId)?.name ?? row.workspaceId) : "All"}
            </td>
            <td>
              {row.state !== "active" && <Badge status={row.state} />}
              {row.error && <p>{failures[row.error] ?? "Answered " + row.error}</p>}
              <p>{row.deliveredAt ? "Last sent " + when(row.deliveredAt) : "Nothing sent yet"}</p>
            </td>
            <td>
              <Action
                label="Remove"
                danger
                title={"Remove webhook to " + row.host + "?"}
                submit={() => api("/agents/webhooks/" + row.id, "DELETE")}
              >
                <p>An agent that is still connected can add it again.</p>
              </Action>
            </td>
          </tr>
        ))}
      </Table>
    </Panel>
  );
}

function WebhookHosts() {
  const result = useRead<{ hosts: string[] }>("/agents/webhook-hosts");
  return (
    <Panel
      title="Webhook hosts"
      tools={
        <Action
          label={
            <>
              <Plus />
              Allow host
            </>
          }
          title="Allow host"
          save="Allow"
          submit={(f) =>
            api("/agents/webhook-hosts/" + encodeURIComponent(text(f, "host").trim()), "PUT")
          }
        >
          <label>
            Host
            <input name="host" required placeholder="hooks.example.com" />
          </label>
          <p>Everyone’s agents can then have run events sent there.</p>
        </Action>
      }
    >
      <Data
        result={{ data: result.data?.hosts, error: result.error }}
        empty="Agents cannot use webhooks until you allow a host"
      >
        {(hosts) =>
          hosts.map((host) => (
            <div key={host} className="line spread">
              <strong className="grow">{host}</strong>
              <Action
                label="Remove"
                danger
                title={"Remove " + host + "?"}
                submit={() => api("/agents/webhook-hosts/" + host, "DELETE")}
              >
                <p>Webhooks to this host end.</p>
              </Action>
            </div>
          ))
        }
      </Data>
    </Panel>
  );
}

function Activity() {
  const { names } = useTargets();
  const [history, set] = useState<number[]>([]);
  const before = history.at(-1);
  const result = useRead<{ calls: Call[]; next: number | null }>(
    "/agents/activity" + (before ? "?before=" + before : ""),
  );
  return (
    <Panel title="Recent activity">
      <Data
        result={{ data: result.data?.calls, error: result.error }}
        empty="Nothing in the last seven days"
      >
        {(rows) => (
          <Table headers={["Time", "Agent", "Action", "Workspace", "Result"]}>
            {rows.map((row) => {
              const { workspaceId, runId } = row;
              const path = "/workspaces/" + workspaceId;
              return (
                <tr key={row.seq}>
                  <td>{when(row.at)}</td>
                  <td>{row.agent}</td>
                  <td>
                    {tools[row.tool] ?? row.tool}
                    {row.calls > 1 && " (" + row.calls + " times)"}
                    {row.host && <code className="sub">{row.host}</code>}
                    {runId && (
                      <code className="sub">
                        {workspaceId ? <Link to={path + "/runs/" + runId}>{runId}</Link> : runId}
                      </code>
                    )}
                  </td>
                  <td>
                    {workspaceId ? (
                      <Link to={path}>{names.get(workspaceId)?.name ?? workspaceId}</Link>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{row.outcome === "ok" ? "Done" : <Badge status={row.outcome} />}</td>
                </tr>
              );
            })}
          </Table>
        )}
      </Data>
      {(before || result.data?.next) && (
        <footer className="row">
          <button disabled={!before} onClick={() => set(history.slice(0, -1))}>
            Newer
          </button>
          <button
            disabled={!result.data?.next}
            onClick={() => result.data?.next && set([...history, result.data.next])}
          >
            Older
          </button>
        </footer>
      )}
    </Panel>
  );
}

function Everyone() {
  const people = useRead<{ people: Person[] }>("/agents/people");
  const { names, sort } = useTargets();
  function summary(rules: Rule[]) {
    const sorted = sort(rules);
    return (Object.keys(levels) as Level[])
      .flatMap((level) => {
        const targets = sorted.filter((r) => r.level === level);
        return targets.length
          ? levels[level] +
              ": " +
              targets.map((r) => names.get(r.target)?.name ?? r.target).join(", ")
          : [];
      })
      .join(" · ");
  }
  return (
    <Panel title="Everyone’s agents">
      <Data
        result={{ data: people.data?.people, error: people.error }}
        empty="Nobody has set up agents"
      >
        {(rows) =>
          rows.map((row) => (
            <div key={row.id} className="line spread">
              <div className="grow">
                <strong>{row.email}</strong>
                <p>{summary(row.rules) || "No access"}</p>
                {row.lastUsed && <p>Last used {when(row.lastUsed)}</p>}
                {row.blocked ? (
                  <p>Turned off by an admin</p>
                ) : (
                  row.off && <p>Turned off by this person</p>
                )}
              </div>
              <Switch
                label={"Agents of " + row.email}
                source={people.data}
                on={!row.blocked}
                save={toggle("/people/" + row.id)}
              />
            </div>
          ))
        }
      </Data>
    </Panel>
  );
}

export function Agents() {
  const { session, loading, error } = useOrg();
  const { owner, orgRole } = session.principal;
  const admin = owner || orgRole === "admin";
  const result = useRead<Overview>("/agents");
  return (
    <>
      <Head title="Agents" description="Choose what AI agents may do on your behalf." />
      <Data result={result}>
        {(data) => (
          <>
            {admin ? (
              <Panel
                title="Allow agents"
                tools={
                  <Switch label="Allow agents" source={data} on={data.enabled} save={toggle("")} />
                }
              >
                {null}
              </Panel>
            ) : (
              !data.enabled && (
                <p className="warning">An admin has to allow agents for this organization first.</p>
              )
            )}
            <Panel title="MCP address" tools={data.address && <CopyButton value={data.address} />}>
              <p className="line">
                {data.address ? (
                  <code>{data.address}</code>
                ) : (
                  "Agents cannot connect to this installation yet"
                )}
              </p>
            </Panel>
            <Data result={loading || error ? { error } : { data }}>
              {(data) => <MyAgents data={data} />}
            </Data>
            {data.webhooks ? (
              data.webhooks.length > 0 && !loading && !error && <Webhooks rows={data.webhooks} />
            ) : (
              <Panel title="Webhooks">
                <ErrorBox error="Webhooks could not be loaded" />
              </Panel>
            )}
            {admin && <WebhookHosts />}
            {admin && <Everyone />}
            {!loading && !error && <Activity />}
          </>
        )}
      </Data>
    </>
  );
}

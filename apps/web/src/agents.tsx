import { useState } from "react";
import { Plus } from "lucide-react";
import { api, text, useOrg, useRead } from "./api";
import { Action, Data, Head, Panel, Switch, Table, useSaved } from "./ui";

type Level = "none" | "view" | "start" | "approve";
type Rule = { target: string; level: Level };
type Overview = {
  enabled: boolean;
  off: boolean;
  blocked: boolean;
  rules: (Rule & { limit: Level; cascades: boolean })[];
};
type Person = { id: string; email: string; off: boolean; blocked: boolean; rules: Rule[] };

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
            <Data result={loading || error ? { error } : { data }}>
              {(data) => <MyAgents data={data} />}
            </Data>
            {admin && <Everyone />}
          </>
        )}
      </Data>
    </>
  );
}

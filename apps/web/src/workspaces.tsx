import { useState } from "react";
import { defaultTerraformVersion, terraformReleases } from "@terroir-infra/domain";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Boxes,
  FolderPlus,
  Lock,
  LockOpen,
  Plus,
  Terminal,
  Workflow,
  Settings2,
} from "lucide-react";
import {
  api,
  body,
  matches,
  org,
  ref,
  rel,
  text,
  useList,
  useOrg,
  useRead,
  when,
  ws,
  type Resource,
} from "./api";
import {
  Action,
  ActionDialog,
  type ActionProps,
  Badge,
  CheckBox,
  CopyButton,
  Data,
  Empty,
  ErrorBox,
  Field,
  Head,
  Managed,
  Panel,
  Reason,
  Remove,
  SearchBox,
  Select,
  Table,
  Tabs,
  choices,
} from "./ui";
import { RunDetail, RunList, queueAction } from "./runs";
import { Outputs, State } from "./state";
import { Variables } from "./variables";
import { GitHub, Gateway } from "./organization";

const modeOptions: [string, string][] = [
  ["inherit", "Inherit default"],
  ["remote", "Remote"],
  ["local", "Local"],
];
function executionMode(f: FormData, key: string) {
  const mode = text(f, "mode");
  return mode === "inherit" ? { "setting-overwrites": { [key]: false } } : { [key]: mode };
}

export function ProjectForm({ project }: { project?: Resource }) {
  const { session, organization } = useOrg();
  const a = project?.attributes;
  if (
    project
      ? !a?.permissions?.["can-update"]
      : !organization?.attributes.permissions?.["can-create-project"]
  )
    return null;
  return (
    <Action
      disabled={a?.["iac-managed"]}
      title={a ? "Project settings" : "New project"}
      label={
        a ? (
          "Edit project"
        ) : (
          <>
            <FolderPlus />
            New project
          </>
        )
      }
      save={a ? "Save changes" : "Create project"}
      submit={(form) =>
        api(
          project ? "/v2/projects/" + project.id : org(session) + "/projects",
          project ? "PATCH" : "POST",
          body(
            "projects",
            {
              revision: a?.revision,
              name: text(form, "name"),
              description: text(form, "description"),
              ...executionMode(form, "default-execution-mode"),
            },
            undefined,
            project?.id,
          ),
        )
      }
    >
      <Field name="name" label="Name" defaultValue={a?.name} />
      <Field name="description" optional label="Description" defaultValue={a?.description} />
      <Select
        name="mode"
        label="Default execution mode"
        value={
          a?.["setting-overwrites"]?.["default-execution-mode"]
            ? a["default-execution-mode"]
            : "inherit"
        }
        options={modeOptions}
      />
    </Action>
  );
}

const canCreateWorkspace = (project: Resource) =>
  project.attributes.permissions?.["can-create-workspace"] === true;

function WorkspaceForm({
  item,
  project,
  onOpen,
}: {
  item?: Resource;
  project?: string;
  onOpen?: (action: ActionProps) => void;
}) {
  const { session, projects, organization } = useOrg();
  const navigate = useNavigate();
  const a = item?.attributes;
  const source = rel(item, "project");
  const options = choices(
    projects.filter((p) =>
      item
        ? p.id === source ||
          (a?.permissions?.["can-move"] && p.attributes.permissions?.["can-move-workspaces"])
        : canCreateWorkspace(p),
    ),
  );
  // A direct workspace grant need not grant access to its parent project.
  if (source && !options.some(([id]) => id === source))
    options.unshift([source, "Current project"]);
  const preferred = source ?? project ?? rel(organization, "default-project");
  const target = options.some(([id]) => id === preferred) ? preferred : options[0]?.[0];
  const canChoose = !item || (!!source && options.length > 1);
  return (
    <Action
      primary
      disabled={a?.["iac-managed"]}
      onOpen={onOpen}
      title={item ? "Workspace settings" : "New workspace"}
      label={
        item ? (
          <>
            <Settings2 />
            Edit settings
          </>
        ) : (
          <>
            <Plus />
            New workspace
          </>
        )
      }
      save={item ? "Save changes" : "Create workspace"}
      submit={async (f) => {
        const attrs = {
          revision: a?.revision,
          name: text(f, "name"),
          description: text(f, "description"),
          "working-directory": text(f, "directory"),
          "terraform-version": text(f, "version"),
          "tag-names": text(f, "tags")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          ...executionMode(f, "execution-mode"),
          "auto-apply": f.has("auto"),
          "auto-apply-run-trigger": f.has("trigger"),
          "queue-all-runs": f.has("queue"),
          "structured-run-output-enabled": f.has("structured"),
          "speculative-enabled": f.has("speculative"),
          "allow-destroy-plan": f.has("destroy"),
        };
        const selected = canChoose ? text(f, "project") : source;
        const payload = body(
          "workspaces",
          attrs,
          selected && selected !== source ? { project: ref("projects", selected) } : undefined,
          item?.id,
        );
        const { data } = await api(
          item ? ws(item.id) : org(session) + "/workspaces",
          item ? "PATCH" : "POST",
          payload,
        );
        if (!item) await navigate({ to: "/workspaces/" + data.id });
      }}
    >
      <Field name="name" label="Name" defaultValue={a?.name} />
      <Field name="description" label="Description" optional defaultValue={a?.description} />
      {canChoose && <Select name="project" label="Project" value={target} options={options} />}
      {item && canChoose && (
        <p>
          Moving to another project changes inherited access and variables. It also cancels pending
          runs and deletes the GitHub callers of this workspace.
        </p>
      )}
      {canChoose && a?.["project-remote-state"] && (
        <p className="warning">
          Moving this workspace shares all outputs, including sensitive values, with every workspace
          in the new project. Workspaces in the old project lose access but may keep copies in their
          state.
        </p>
      )}
      <div className="columns">
        <Select
          name="mode"
          label="Execution mode"
          value={a?.["setting-overwrites"]?.["execution-mode"] ? a["execution-mode"] : "inherit"}
          options={modeOptions}
        />
        <Select
          name="version"
          label="Terraform version"
          value={a?.["terraform-version"] ?? defaultTerraformVersion}
          options={
            a?.name === "platform-bootstrap"
              ? [defaultTerraformVersion]
              : terraformReleases.map((r) => r.version)
          }
        />
      </div>
      <Field
        name="directory"
        label="Working directory"
        placeholder="Repository root"
        optional
        defaultValue={a?.["working-directory"]}
      />
      <Field
        name="tags"
        label="Tags, comma separated"
        optional
        defaultValue={a?.["tag-names"]?.join(", ")}
      />
      <CheckBox
        name="speculative"
        label="Allow speculative plans"
        checked={a?.["speculative-enabled"] ?? true}
      />
      <CheckBox
        name="destroy"
        label="Allow destroy plans"
        checked={a?.["allow-destroy-plan"] ?? true}
      />
      <CheckBox name="queue" label="Queue all runs" checked={a?.["queue-all-runs"] === true} />
      <CheckBox
        name="structured"
        label="Structured run output"
        checked={a?.["structured-run-output-enabled"] === true}
      />
      <CheckBox
        name="trigger"
        label="Automatically apply triggered runs"
        checked={a?.["auto-apply-run-trigger"] === true}
      />
      <CheckBox name="auto" label="Apply changes automatically" checked={a?.["auto-apply"]} />
      <p>Plan code can read state and sensitive variables. Only run trusted code.</p>
    </Action>
  );
}

export function Workspaces({ project }: { project?: string }) {
  const { session, projects, workspaces, error, loading } = useOrg();
  const [search, change] = useState("");
  const [filter, set] = useState("All workspaces");
  // A live update can move the button from the empty state into the header mid-edit.
  const [creating, open] = useState<ActionProps>();
  const navigate = useNavigate();
  const current = projects.find((p) => p.id === project);
  const rows = project ? workspaces.filter((w) => w.projectId === project) : workspaces;
  const filters: Record<string, (w: (typeof rows)[number]) => boolean> = {
    "All workspaces": () => true,
    ...(session.principal.owner
      ? {
          "Awaiting approval": (w: (typeof rows)[number]) =>
            ["planned", "planned_and_saved"].includes(String(w.attributes["current-run-status"])),
        }
      : { Local: (w: (typeof rows)[number]) => w.attributes["execution-mode"] === "local" }),
    Drifted: (w) => w.attributes["drift-status"] === "drifted",
    Locked: (w) => !!w.attributes.locked,
    "Auto-apply": (w) => !!w.attributes["auto-apply"],
  };
  const shown = rows
    .filter(filters[filter] ?? filters["All workspaces"])
    .filter((w) =>
      matches(
        search,
        w.attributes.name,
        w.attributes.description,
        w.project?.attributes.name,
        w.attributes["tag-names"],
        rel(w, "current-run"),
      ),
    )
    .sort((a, b) => a.attributes.name.localeCompare(b.attributes.name));
  if (project && !current && !loading && !error)
    return (
      <Empty title="Project unavailable">
        <Link to="/workspaces">Back to workspaces</Link>
      </Empty>
    );
  const create = (project
    ? current && canCreateWorkspace(current)
    : projects.some(canCreateWorkspace)) && <WorkspaceForm project={project} onOpen={open} />;
  const projectFilter = (
    <select
      aria-label="Filter by project"
      value={project ?? ""}
      onChange={(e) =>
        void navigate({
          to: e.target.value ? "/projects/" + e.target.value : "/workspaces",
        })
      }
    >
      <option value="">All projects</option>
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.attributes.name}
        </option>
      ))}
    </select>
  );
  return (
    <>
      <Head
        title={current?.attributes.name ?? "Workspaces"}
        badges={<Managed item={current} />}
        description={
          current
            ? current.attributes.description || "Project in " + session.organization
            : session.organization +
              " · " +
              projects.length +
              (projects.length === 1 ? " project" : " projects")
        }
      >
        {(!project || current) && <ProjectForm project={current} />}
        {current?.attributes.permissions?.["can-destroy"] && !loading && !error && !rows.length && (
          <Action
            title={"Delete " + current.attributes.name + "?"}
            label="Delete project"
            disabled={current.attributes["iac-managed"]}
            danger
            submit={async () => {
              await api("/v2/projects/" + current.id, "DELETE", {
                revision: current.attributes.revision,
              });
              await navigate({ to: "/workspaces", replace: true });
            }}
          >
            <p>
              You are about to delete the project <strong>{current.attributes.name}</strong>.
            </p>
          </Action>
        )}
        {!!rows.length && create}
      </Head>
      <Managed item={current} editing />
      {creating && <ActionDialog opened={creating} close={() => open(undefined)} />}
      {error ? (
        <ErrorBox error={error} />
      ) : loading ? (
        <p role="status">Loading workspaces…</p>
      ) : !rows.length ? (
        <>
          {(project || projects.length > 1) && <div className="row">{projectFilter}</div>}
          <section className="welcome">
            <Boxes />
            <h2>
              {!create
                ? "No visible workspaces"
                : project
                  ? "No workspaces in this project"
                  : "Create your first workspace"}
            </h2>
            <p>
              {create ? (
                <>
                  A workspace stores state and run history. Once you create it, copy its{" "}
                  <code>cloud</code> block into your Terraform configuration.
                </>
              ) : (
                "Ask your organization administrator for access to a workspace."
              )}
            </p>
            {create}
          </section>
        </>
      ) : (
        <>
          <section className="metrics" aria-label="Filter workspaces">
            {Object.entries(filters).map(([name, predicate]) => (
              <button key={name} aria-pressed={filter === name} onClick={() => set(name)}>
                <small>{name}</small>
                <strong>{rows.filter(predicate).length}</strong>
              </button>
            ))}
          </section>
          <div className="spread workspace-filters">
            <SearchBox
              id="workspace-search"
              label="Search workspaces, projects, tags…"
              placeholder="Search workspaces"
              value={search}
              change={change}
            />
            {projectFilter}
            <span role="status" className="sr-only">
              {shown.length} {shown.length === 1 ? "workspace" : "workspaces"}
            </span>
          </div>
          <section className="workspace-results">
            {!shown.length ? (
              <Empty title="No matching workspaces">
                <button
                  onClick={() => {
                    set("All workspaces");
                    change("");
                    document.getElementById("workspace-search")?.focus();
                  }}
                >
                  Clear filters
                </button>
              </Empty>
            ) : (
              <Table
                headers={["Workspace", "Project", "Current run", "Execution", "Drift", "Updated"]}
              >
                {shown.map((w) => {
                  const a = w.attributes,
                    run = rel(w, "current-run");
                  return (
                    <tr key={w.id}>
                      <td>
                        <div className="row">
                          <Boxes />
                          <Link className="strong" to={"/workspaces/" + w.id}>
                            {a.name}
                          </Link>
                          {a.locked && <Lock aria-label="Locked" />}
                          <Managed item={w} />
                        </div>
                        {!!a["tag-names"]?.length && (
                          <div className="tags">
                            {a["tag-names"].map((tag) => (
                              <button
                                className="chip"
                                key={tag}
                                aria-label={"Search for " + tag}
                                onClick={() => change(tag)}
                              >
                                {tag}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                      <td>{w.project?.attributes.name ?? "—"}</td>
                      <td>
                        {run ? (
                          <Link to={"/workspaces/" + w.id + "/runs/" + run}>
                            {a["current-run-status"] ? (
                              <Badge status={a["current-run-status"]} />
                            ) : (
                              <code>{run.slice(0, 12)}</code>
                            )}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        {a["execution-mode"]} · {a["terraform-version"]}
                      </td>
                      <td>
                        <Badge status={w.attributes["drift-status"]} />
                      </td>
                      <td>{when(a["updated-at"])}</td>
                    </tr>
                  );
                })}
              </Table>
            )}
          </section>
        </>
      )}
    </>
  );
}
function LockDetails({ item }: { item: Resource }) {
  const holder = item.attributes["lock-holder-name"];
  const reason = item.attributes["lock-reason"];
  const name = typeof holder === "string" && holder ? holder : rel(item, "locked-by");
  const why = typeof reason === "string" && reason;
  if (!name && !why) return null;
  return (
    <p className="warning">
      {name && (
        <>
          Locked by <strong>{name}</strong>
        </>
      )}
      {name && why && " · "}
      {why}
    </p>
  );
}
export function lockAction(item: Resource, force = false): ActionProps | undefined {
  const a = item.attributes;
  const action = force ? "force-unlock" : a.locked ? "unlock" : "lock";
  if (!a.permissions?.["can-" + action]) return;
  const expectedLockId = a["lock-id"];
  if (action !== "lock" && typeof expectedLockId !== "string") return;
  const label = force ? "Force unlock" : a.locked ? "Unlock" : "Lock";
  return {
    title: label + " " + a.name,
    danger: force,
    confirm: force ? a.name : undefined,
    label: (
      <>
        {a.locked ? <LockOpen /> : <Lock />}
        {label}
      </>
    ),
    submit: (f) =>
      api(ws(item.id) + "/actions/" + action, "POST", {
        reason: text(f, "reason"),
        expectedLockId,
      }),
    children: (
      <>
        {a.locked && <LockDetails item={item} />}
        {force && (
          <p className="warning">
            Verify the writer has stopped before unlocking. An interrupted apply can leave untracked
            resources.
          </p>
        )}
        {a.locked && !force ? <p>Release the current lock on {a.name}.</p> : <Reason />}
      </>
    ),
  };
}
const tabs = {
  "": "Overview",
  runs: "Runs",
  state: "State",
  variables: "Variables",
  settings: "Settings",
};
export function Workspace({ id, tab = "", run }: { id: string; tab?: string; run?: string }) {
  const item = useRead(ws(id));
  const navigate = useNavigate();
  return (
    <Data result={item}>
      {({ data }) => {
        const a = data.attributes;
        const lock = lockAction(data);
        const queue = queueAction(data, navigate);
        return (
          <>
            <Head
              title={a.name}
              badges={
                <>
                  {a.locked && <Badge status="Locked" />}
                  <Managed item={data} />
                </>
              }
              description={a.description || id}
            >
              {lock && <Action {...lock} />}
              {queue && <Action {...queue} />}
            </Head>
            {a.locked && <LockDetails item={data} />}
            <Tabs base={"/workspaces/" + id} items={tabs} current={tab} />
            {tab === "runs" ? (
              run ? (
                <RunDetail id={run} workspace={data} />
              ) : (
                <RunList workspace={data} />
              )
            ) : tab === "state" ? (
              <State item={data} />
            ) : tab === "variables" ? (
              <Variables item={data} />
            ) : tab === "settings" ? (
              <Settings item={data} />
            ) : (
              <Overview item={data} />
            )}
          </>
        );
      }}
    </Data>
  );
}
function Overview({ item }: { item: Resource }) {
  const { session, projects } = useOrg();
  const a = item.attributes;
  const project = projects.find((p) => p.id === rel(item, "project"));
  const configuration = [
    "terraform {",
    "  cloud {",
    "    hostname = " + JSON.stringify(location.host),
    "    organization = " + JSON.stringify(session.organization),
    "    workspaces { name = " + JSON.stringify(a.name) + " }",
    "  }",
    "}",
  ].join("\n");
  return (
    <>
      <section className="metrics">
        {Object.entries({
          Project: project && <Link to={"/projects/" + project.id}>{project.attributes.name}</Link>,
          Execution: a["execution-mode"],
          Terraform: a["terraform-version"],
          Resources: a["resource-count"],
          "Auto-apply": a["auto-apply"] ? "Enabled" : "Disabled",
        }).map(([key, value]) => (
          <div key={key}>
            <small>{key}</small>
            <b>{value ?? "—"}</b>
          </div>
        ))}
      </section>
      {a["execution-mode"] === "remote" && <RunList workspace={item} recent />}
      <div className="columns">
        <Panel
          title={
            <>
              <Terminal />
              Connect Terraform
            </>
          }
          tools={<CopyButton value={configuration} />}
        >
          <div className="pad stack">
            <p>Add this block to your configuration, then sign in and initialize Terraform.</p>
            <pre>{configuration}</pre>
            <code>
              terraform login {location.host}
              <br />
              terraform init
            </code>
          </div>
        </Panel>
        <Outputs path={ws(item.id) + "/current-state-version-outputs"} />
      </div>
    </>
  );
}
function Settings({ item }: { item: Resource }) {
  const unlock = lockAction(item, true);
  const { session } = useOrg();
  const navigate = useNavigate();
  const a = item.attributes;
  const edit = a.permissions?.["can-update"];
  return (
    <>
      <Panel title="Configuration" tools={edit && <WorkspaceForm item={item} />}>
        <Managed item={item} editing />

        <dl>
          {Object.entries({
            "Workspace ID": item.id,
            "Working directory": a["working-directory"] || "Repository root",
            "Speculative plans": a["speculative-enabled"] ? "Allowed" : "Disabled",
            "Destroy plans": a["allow-destroy-plan"] ? "Allowed" : "Disabled",
            Tags: a["tag-names"]?.join(", ") || "—",
          }).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </Panel>
      {a.permissions?.["can-manage-sharing"] && <Sharing item={item} />}
      {edit && (
        <>
          <Triggers item={item} />
        </>
      )}
      {session.principal.owner && <GitHub workspace={item} />}
      {a.permissions?.["can-read-gateway"] && <Gateway workspace={item} />}
      {(unlock || a.permissions?.["can-destroy"]) && (
        <Panel title="Maintenance">
          <div className="pad row">
            {unlock && <Action {...unlock} />}
            {a.permissions?.["can-destroy"] && (
              <Action
                label="Delete workspace"
                disabled={a["iac-managed"]}
                danger
                title={"Delete " + a.name + "?"}
                confirm={a.name}
                submit={async () => {
                  await api(ws(item.id) + "/actions/safe-delete", "POST", { revision: a.revision });
                  await navigate({ to: "/workspaces" });
                }}
              >
                <p>Delete this workspace only after destroying all managed resources.</p>
              </Action>
            )}
          </div>
        </Panel>
      )}
    </>
  );
}
function Sharing({ item }: { item: Resource }) {
  const { workspaces, loading, error } = useOrg();
  const path = ws(item.id) + "/relationships/remote-state-consumers";
  const consumers = useList(path);
  const scope = item.attributes["global-remote-state"]
    ? "organization"
    : item.attributes["project-remote-state"]
      ? "project"
      : "specific";
  return (
    <Panel title="Output sharing">
      <div className="pad stack">
        <p className="warning">
          Approved consumers receive all outputs. Sensitive values can enter downstream state.
        </p>
        <Data result={consumers} empty={false}>
          {(rows) => (
            <>
              <p>
                {scope === "specific"
                  ? rows.map((r) => r.attributes.name ?? r.id).join(", ") || "No consumers"
                  : "Shared with this " + scope}
              </p>
              <div className="row">
                <Action
                  label="Change scope"
                  disabled={item.attributes["iac-managed"]}
                  title="Change sharing scope"
                  submit={(f) =>
                    api(
                      ws(item.id),
                      "PATCH",
                      body(
                        "workspaces",
                        {
                          "global-remote-state": text(f, "scope") === "organization",
                          "project-remote-state": text(f, "scope") === "project",
                          revision: item.attributes.revision,
                        },
                        undefined,
                        item.id,
                      ),
                    )
                  }
                >
                  <p>
                    Choosing a project or organization clears individual grants. Switching back to
                    specific workspaces revokes shared access until you select consumers. Sensitive
                    outputs can enter downstream state.
                  </p>
                  <Select
                    name="scope"
                    label="Scope"
                    value={scope}
                    options={["specific", "project", "organization"]}
                  />
                </Action>
                {scope === "specific" && (
                  <Action
                    label="Choose consumers"
                    title="Choose consumers"
                    disabled={
                      item.attributes["iac-managed"] ||
                      loading ||
                      !!error ||
                      rows.some((row) => !workspaces.some((w) => w.id === row.id))
                    }
                    submit={(f) =>
                      api(path, "PATCH", {
                        revision: item.attributes.revision,
                        previous: rows.map((row) => row.id),
                        data: f.getAll("consumer").map((id) => ({ id, type: "workspaces" })),
                      })
                    }
                  >
                    <p>
                      This replaces the consumer list. Selected workspaces receive sensitive outputs
                      that can enter downstream state.
                    </p>
                    {workspaces.every((w) => w.id === item.id) && (
                      <p>No other workspaces are available.</p>
                    )}
                    {workspaces
                      .filter((w) => w.id !== item.id)
                      .map((w) => (
                        <label className="check" key={w.id}>
                          <input
                            type="checkbox"
                            name="consumer"
                            value={w.id}
                            defaultChecked={rows.some((c) => c.id === w.id)}
                          />
                          {w.attributes.name}
                        </label>
                      ))}
                  </Action>
                )}
              </div>
              {scope === "specific" && error && <ErrorBox error={error} />}
            </>
          )}
        </Data>
      </div>
    </Panel>
  );
}
function Triggers({ item }: { item: Resource }) {
  const { workspaces } = useOrg();
  const path = ws(item.id) + "/run-triggers";
  const result = useList(path + "?filter[run-trigger][type]=inbound");
  return (
    <Panel
      title={
        <>
          <Workflow />
          Run triggers
        </>
      }
      tools={
        <Action
          label="Add trigger"
          title="Add an upstream workspace"
          submit={(f) =>
            api(
              path,
              "POST",
              body("run-triggers", {}, { sourceable: ref("workspaces", text(f, "source")) }),
            )
          }
        >
          <p>Queue a run after an upstream apply changes state.</p>
          <Select
            name="source"
            label="Source workspace"
            options={choices(workspaces.filter((w) => w.id !== item.id))}
          />
        </Action>
      }
    >
      <Data result={result} empty="No upstream workspaces">
        {(rows) =>
          rows.map((row) => (
            <div key={row.id} className="line spread">
              <div>
                <Link to={"/workspaces/" + rel(row, "sourceable")}>
                  {String(row.attributes["sourceable-name"] ?? rel(row, "sourceable"))}
                </Link>
                {row.attributes["failed-delivery-id"] != null && (
                  <p className="warning" role="alert">
                    Trigger delivery paused after five failed attempts.{" "}
                    {String(row.attributes["delivery-error"])}
                  </p>
                )}
              </div>
              <div className="row">
                {row.attributes["failed-delivery-id"] != null &&
                  item.attributes.permissions?.["can-queue-apply"] && (
                    <Action
                      label="Retry delivery"
                      title="Retry this run trigger?"
                      submit={() =>
                        api("/run-triggers/" + row.id + "/retry", "POST", {
                          deliveryId: row.attributes["failed-delivery-id"],
                        })
                      }
                    >
                      <p>
                        Fix the delivery issue first. The next check will look for the original run.
                        If a new plan is needed, it will require approval before applying.
                      </p>
                    </Action>
                  )}
                <Managed item={row} />
                <Remove
                  disabled={row.attributes["iac-managed"]}
                  path={"/v2/run-triggers/" + row.id}
                  name="trigger"
                />
              </div>
            </div>
          ))
        }
      </Data>
    </Panel>
  );
}

import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { LockKeyhole, Plus } from "lucide-react";
import {
  api,
  body,
  org,
  ref,
  rels,
  text,
  useList,
  useOrg,
  useRead,
  ws,
  type Resource,
} from "./api";
import {
  Action,
  Managed,
  CheckBox,
  Data,
  Field,
  Head,
  Panel,
  Remove,
  Select,
  Table,
  choices,
} from "./ui";

function VariableFields({ item }: { item?: Resource }) {
  const a = item?.attributes;
  const [sensitive, set] = useState(a?.sensitive ?? false);
  const [category, select] = useState(a?.category ?? "terraform");

  return (
    <>
      <Field name="key" label="Key" defaultValue={a?.key} />
      <label>
        Category
        <select name="category" value={category} onChange={(e) => select(e.target.value)}>
          <option value="terraform">Terraform</option>
          <option value="env">Environment</option>
        </select>
      </label>
      <label className="check">
        <input
          type="checkbox"
          name="sensitive"
          checked={sensitive}
          onChange={(e) => set(e.target.checked)}
        />
        Sensitive · write only
      </label>
      <label>
        Value
        <textarea
          name="value"
          rows={4}
          className={sensitive ? "masked" : undefined}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          defaultValue={a?.sensitive ? "" : String(a?.value ?? "")}
        />
      </label>
      {a?.sensitive && (
        <p>
          Leave the value blank to keep the existing secret. To change its key, category or HCL
          setting, enter the value again.
        </p>
      )}
      {category === "terraform" && (
        <CheckBox label="Parse Terraform value as HCL" name="hcl" checked={a?.hcl} />
      )}
      <Field name="description" optional label="Description" defaultValue={a?.description} />
    </>
  );
}
function VariableForm({ path, item }: { path: string; item?: Resource }) {
  return (
    <Action
      label={
        item ? (
          "Edit"
        ) : (
          <>
            <Plus />
            New variable
          </>
        )
      }
      disabled={item?.attributes["iac-managed"]}
      primary={!item}
      title={item ? "Edit variable" : "New variable"}
      save="Save variable"
      submit={(form) => {
        const value = String(form.get("value") ?? "");
        const attrs = {
          key: text(form, "key"),
          value: item?.attributes.sensitive && !value ? undefined : value,
          description: text(form, "description"),
          category: text(form, "category"),
          hcl: form.has("hcl"),
          sensitive: form.has("sensitive"),
        };
        return api(
          item ? path + "/" + item.id : path,
          item ? "PATCH" : "POST",
          body("vars", attrs, undefined, item?.id),
        );
      }}
    >
      <VariableFields item={item} />
    </Action>
  );
}
function Rows({
  path,
  title,
  editable,
  effective,
}: {
  path: string;
  title: string;
  editable?: boolean;
  effective?: boolean;
}) {
  const result = useList(path);
  return (
    <Panel title={title} tools={editable && <VariableForm path={path} />}>
      <Data result={result} empty="No variables">
        {(rows) => (
          <Table
            headers={[
              "Key",
              "Category",
              "Value",
              ...(editable ? ["Actions"] : effective ? ["Source"] : []),
            ]}
          >
            {rows.map((row) => {
              const a = row.attributes;
              return (
                <tr key={row.id}>
                  <td>
                    <code>{a.key}</code> <Managed item={row} />
                    <p>{a.description}</p>
                  </td>
                  <td>
                    {a.category} {a.hcl && <span className="chip">HCL</span>}
                  </td>
                  <td>
                    {a.sensitive ? (
                      <span className="row">
                        <LockKeyhole />
                        Sensitive
                      </span>
                    ) : (
                      <code>{String(a.value ?? "")}</code>
                    )}
                  </td>
                  {editable ? (
                    <td>
                      <div className="row">
                        <VariableForm item={row} path={path} />
                        <Remove
                          disabled={a["iac-managed"]}
                          name={a.key ?? "variable"}
                          path={path + "/" + row.id}
                        />
                      </div>
                    </td>
                  ) : effective ? (
                    <td>
                      {a["source-name"]}
                      <p>
                        {a.source}
                        {a.priority ? " · Priority" : ""}
                      </p>
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </Table>
        )}
      </Data>
    </Panel>
  );
}
export function Variables({ item }: { item: Resource }) {
  if (!item.attributes.permissions?.["can-read-variable"]) return <p>Variable access required.</p>;
  return (
    <>
      <Rows
        title="Workspace variables"
        path={ws(item.id) + "/vars"}
        editable={item.attributes.permissions?.["can-update-variable"]}
      />
      <Rows title="Effective variables" path={ws(item.id) + "/all-vars"} effective />
      <p>
        Effective values include inherited sets and workspace overrides. Command line inputs can
        also affect an individual run.
      </p>
    </>
  );
}
function SetForm({ item }: { item?: Resource }) {
  const { session, projects } = useOrg();
  const navigate = useNavigate();
  const a = item?.attributes;
  return (
    <Action
      disabled={item?.attributes["iac-managed"]}
      primary={!item}
      label={
        item ? (
          "Edit"
        ) : (
          <>
            <Plus />
            New variable set
          </>
        )
      }
      save="Save set"
      title={item ? "Edit variable set" : "New variable set"}
      submit={async (f) => {
        const attrs = {
          name: text(f, "name"),
          description: text(f, "description"),
          global: f.has("global"),
          priority: f.has("priority"),
        };
        const { data } = await api(
          item ? "/v2/varsets/" + item.id : org(session) + "/varsets",
          item ? "PATCH" : "POST",
          body(
            "varsets",
            attrs,
            text(f, "project") ? { parent: ref("projects", text(f, "project")) } : undefined,
            item?.id,
          ),
        );
        if (!item) await navigate({ to: "/variables/" + data.id });
      }}
    >
      <Field name="name" label="Name" defaultValue={a?.name} />
      <Field name="description" optional label="Description" defaultValue={a?.description} />
      {!item && (
        <Select
          name="project"
          label="Owner"
          options={[["", "Organization"], ...choices(projects)]}
          optional
        />
      )}
      <CheckBox name="global" label="Apply to all workspaces" checked={a?.global} />
      <CheckBox name="priority" label="Priority set" checked={a?.priority} />
      <p>Users who run plans in linked workspaces can access these variables through Terraform.</p>
    </Action>
  );
}
function Assignments({ item, kind }: { item: Resource; kind: "workspaces" | "projects" }) {
  const items = useOrg()[kind];
  const path = "/v2/varsets/" + item.id + "/relationships/" + kind;
  const linked = rels(item, kind);
  const payload = (id: string) => ({ data: [{ id, type: kind }] });
  return (
    <Panel
      title={kind === "projects" ? "Projects" : "Workspaces"}
      tools={
        <Action
          label="Attach"
          disabled={item.attributes["iac-managed"]}
          title={"Attach to " + kind}
          submit={(f) => api(path, "POST", payload(text(f, "target")))}
        >
          <Select
            label="Target"
            name="target"
            options={choices(items.filter((row) => !linked.includes(row.id)))}
          />
          <p>
            All variables, including secrets, become available to Terraform at this destination.
            {rels(item, "parent")[0]?.startsWith("prj-") &&
              " Attaching a set that contains secrets to a workspace requires project admin access."}
          </p>
        </Action>
      }
    >
      {!linked.length && <p className="pad">None attached</p>}
      {linked.map((id) => {
        const name = items.find((row) => row.id === id)?.attributes.name ?? id;
        return (
          <div key={id} className="line spread">
            {name}
            <Remove
              disabled={item.attributes["iac-managed"]}
              label="Detach"
              name={name}
              payload={payload(id)}
              path={path}
            />
          </div>
        );
      })}
    </Panel>
  );
}
export function Sets({ id }: { id?: string }) {
  const { session, projects } = useOrg();
  const navigate = useNavigate();
  const list = useList(id ? "" : org(session) + "/varsets");
  const detail = useRead(id ? "/v2/varsets/" + id : "");
  return id ? (
    <Data result={detail}>
      {({ data }) => (
        <>
          <Head
            badges={<Managed item={data} />}
            title={data.attributes.name}
            description={data.attributes.description}
          >
            <SetForm item={data} />
            <Action
              danger
              title="Delete variable set?"
              label="Delete set"
              disabled={data.attributes["iac-managed"]}
              confirm={data.attributes.name}
              submit={async () => {
                await api("/v2/varsets/" + id, "DELETE");
                await navigate({ to: "/variables" });
              }}
            >
              <p>All linked workspaces will lose these variables.</p>
            </Action>
          </Head>
          <Rows title="Variables" path={"/v2/varsets/" + id + "/relationships/vars"} editable />
          {data.attributes.global ? (
            <p>Applied to all workspaces.</p>
          ) : (
            <div className="columns">
              <Assignments item={data} kind="projects" />
              <Assignments item={data} kind="workspaces" />
            </div>
          )}
        </>
      )}
    </Data>
  ) : (
    <>
      <Head title="Variable sets" description="Reusable values and secrets for Terraform runs.">
        <SetForm />
      </Head>
      <Panel>
        <Data result={list} empty="No variable sets">
          {(rows) => (
            <Table headers={["Set", "Scope", "Variables", "Priority"]}>
              {rows.map((item) => (
                <tr key={item.id}>
                  <td>
                    <Link className="strong" to={"/variables/" + item.id}>
                      {item.attributes.name}
                    </Link>{" "}
                    <Managed item={item} />
                    <p>{item.attributes.description}</p>
                  </td>
                  <td>
                    {item.attributes.global
                      ? "All workspaces"
                      : rels(item, "projects")
                          .map((id) => projects.find((p) => p.id === id)?.attributes.name ?? id)
                          .concat(rels(item, "workspaces"))
                          .join(", ") || "Unassigned"}
                  </td>
                  <td>{rels(item, "vars").length}</td>
                  <td>{item.attributes.priority ? "Yes" : "No"}</td>
                </tr>
              ))}
            </Table>
          )}
        </Data>
      </Panel>
    </>
  );
}

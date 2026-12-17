import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Download, LockKeyhole } from "lucide-react";
import {
  api,
  rel,
  text,
  useList,
  useOrg,
  useRead,
  when,
  ws,
  type Resource,
  type Envelope,
} from "./api";
import { Action, Badge, Data, Panel, Reason, Table } from "./ui";

export function Outputs({ path }: { path: string }) {
  const result = useList(path);
  return (
    <Panel title="Outputs">
      <Data result={result} empty="No outputs">
        {(rows) =>
          rows.map((row) => (
            <div className="line stack" key={row.id}>
              <div className="spread">
                <code>{row.attributes.name}</code>
                <small>{String(row.attributes.type ?? "")}</small>
              </div>
              {row.attributes.sensitive ? (
                <span className="row">
                  <LockKeyhole />
                  Sensitive
                </span>
              ) : (
                <pre>{JSON.stringify(row.attributes.value, null, 2)}</pre>
              )}
            </div>
          ))
        }
      </Data>
    </Panel>
  );
}

export function State({ item }: { item: Resource }) {
  const read = item.attributes.permissions?.["can-read-state-versions"];
  const edit =
    useOrg().session.principal.owner || !!item.attributes.permissions?.["can-manage-sharing"];
  const [pages, load] = useState(1);
  const [stagedPages, loadStaged] = useState(1);
  const versions = useList(read ? ws(item.id) + "/state-versions" : "", pages);
  const staged = useList(edit ? ws(item.id) + "/staged-states" : "", stagedPages);
  const [selected, set] = useState("");
  const [previous, compare] = useState("");
  if (!read) return <Outputs path={ws(item.id) + "/current-state-version-outputs"} />;
  return (
    <>
      {edit && (staged.data?.length || staged.error) ? (
        <Panel title="Staged state">
          <p className="pad warning">
            These writes were refused. Verify actual resources, lineage and serial before adopting a
            checkpoint.
          </p>
          <Data result={staged}>
            {(rows) =>
              rows.map((row) => (
                <div className="line stack" key={row.id}>
                  <p>
                    {row.attributes["diagnostic-only"]
                      ? "Unverified backup"
                      : "Serial #" + row.attributes.serial}{" "}
                    · {row.attributes["failure-reason"]}
                  </p>
                  <code>
                    {row.attributes.lineage && row.attributes.lineage + " · "}
                    {row.attributes["receipt-id"]}
                  </code>
                  {versions.data && (
                    <Tools version={row} item={item} head={versions.data[0]} staged edit={edit} />
                  )}
                </div>
              ))
            }
          </Data>
          {staged.more && (
            <div className="line">
              <button onClick={() => loadStaged(stagedPages + 1)}>Load earlier checkpoints</button>
            </div>
          )}
        </Panel>
      ) : null}
      <Panel
        title="State versions"
        tools={
          <span className="row">
            <LockKeyhole />
            Encrypted
          </span>
        }
      >
        <Data result={versions} empty="No saved state">
          {(rows) => {
            const current = rows.find((row) => row.id === selected) ?? rows[0];
            const a = current.attributes;
            const from = rows.find((row) => row.id === previous && row.id !== current.id);
            return (
              <>
                <Table headers={["Serial", "Created", "Resources", "Terraform", "Origin", "Size"]}>
                  {rows.map((row, i) => {
                    const info = row.attributes,
                      run = rel(row, "run");
                    return (
                      <tr key={row.id}>
                        <td>
                          <div className="row">
                            <button
                              aria-pressed={row.id === current.id}
                              onClick={() => {
                                set(row.id);
                                compare("");
                              }}
                            >
                              #{info.serial}
                            </button>
                            {i === 0 && <Badge status="Current" />}
                            {info["marker-pending"] && <Badge status="Publication pending" />}
                          </div>
                        </td>
                        <td>{when(info["created-at"])}</td>
                        <td>{info["resource-count"] ?? "—"}</td>
                        <td>{info["terraform-version"]}</td>
                        <td>
                          {run ? (
                            <Link to={"/workspaces/" + item.id + "/runs/" + run}>
                              {run.slice(0, 12)}
                            </Link>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>{info.size?.toLocaleString()} B</td>
                      </tr>
                    );
                  })}
                </Table>
                {versions.more && (
                  <div className="line">
                    <button onClick={() => load(pages + 1)}>Load earlier versions</button>
                  </div>
                )}
                <div className="line spread">
                  <h2>Serial #{a.serial}</h2>
                  <Tools version={current} head={rows[0]} item={item} edit={edit} />
                </div>
                <dl>
                  <div>
                    <dt>Version</dt>
                    <dd>
                      <code>{current.id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Lineage</dt>
                    <dd>
                      <code>{a.lineage}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Encryption key</dt>
                    <dd>{String(a["kek-id"] ?? "—")}</dd>
                  </div>
                  <div>
                    <dt>SHA-256</dt>
                    <dd>
                      <code>{a.sha256}</code>
                    </dd>
                  </div>
                </dl>
                {rows.length > 1 && (
                  <div className="line stack">
                    <label>
                      Compare with
                      <select value={from?.id ?? ""} onChange={(e) => compare(e.target.value)}>
                        <option value="">Select a baseline</option>
                        {rows
                          .filter((row) => row.id !== current.id)
                          .map((row) => (
                            <option key={row.id} value={row.id}>
                              #{row.attributes.serial} · {when(row.attributes["created-at"])}
                            </option>
                          ))}
                      </select>
                    </label>
                    {from && <Diff from={from.id} to={current.id} />}
                  </div>
                )}
                <Outputs path={"/v2/state-versions/" + current.id + "/outputs"} />
              </>
            );
          }}
        </Data>
      </Panel>
    </>
  );
}
function Tools({
  item,
  version,
  head,
  staged,
  edit,
}: {
  item: Resource;
  version: Resource;
  head?: Resource;
  staged?: boolean;
  edit: boolean;
}) {
  const action = staged ? "Adopt" : "Restore";
  const link = version.attributes["hosted-state-download-url"];
  return (
    <div className="row">
      {link && (
        <Action
          label={
            <>
              <Download />
              Download
            </>
          }
          title="Download raw state?"
          submit={async () => {
            const url = new URL(link, location.origin);
            if (url.origin !== location.origin || !url.pathname.startsWith("/api/v2/"))
              throw new Error("State download unavailable.");
            const res = await fetch(url.pathname.replace("/api/v2/", "/api/internal/v2/"), {
              cache: "no-store",
            });
            if (!res.ok || !res.url.startsWith(location.origin + "/"))
              throw new Error("Cannot download state. Check your permissions.");
            const a = document.createElement("a");
            a.href = URL.createObjectURL(await res.blob());
            a.download = version.id + ".tfstate";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
          }}
        >
          <p>
            This file contains secrets in plain text. Store it securely and never commit it to
            source control.
          </p>
        </Action>
      )}
      {staged && version.attributes.adoptable === false ? (
        <p>
          Adoption is unavailable.{" "}
          {version.attributes["diagnostic-only"] === true
            ? "Terroir could not validate this file. Download it and check its contents against your infrastructure before repairing state."
            : version.attributes["output-projection-too-large"] === true
              ? "The outputs exceed the workspace limit. Download the checkpoint and review the outputs before repairing state."
              : version.attributes.lineage
                ? "Check the interrupted run and verify the executor has stopped."
                : "This checkpoint has no lineage. Download it and reconcile the recorded resources with your cloud inventory."}
        </p>
      ) : (
        edit &&
        version.id !== head?.id && (
          <Action
            danger
            label={action}
            title={action + " serial #" + version.attributes.serial + "?"}
            confirm={item.attributes.name}
            submit={(f) =>
              api(
                "/v2/" +
                  (staged ? "staged-states/" : "state-versions/") +
                  version.id +
                  "/actions/" +
                  (staged ? "adopt" : "rollback"),
                "POST",
                { reason: text(f, "reason"), expectedHeadId: head?.id ?? null },
              )
            }
          >
            {staged && (
              <p className="warning">
                Adopting a checkpoint for an interrupted apply unblocks the run queue. Verify the
                checkpoint against the actual resources before proceeding.
              </p>
            )}
            <p>
              This creates a new state version. Real resources will stay unchanged. Reconcile
              differences and review a fresh plan before applying.
            </p>
            <code>Current checkpoint {head?.id ?? "None"}</code>
            <Reason />
          </Action>
        )
      )}
    </div>
  );
}
function Diff({ from, to }: { from: string; to: string }) {
  const result = useRead<
    Envelope<{ attributes: Record<"added" | "changed" | "removed", string[]> }>
  >("/v2/state-versions/" + to + "/diff?from=" + from);
  return (
    <Data result={result}>
      {({ data }) => (
        <div className="columns">
          {(["added", "changed", "removed"] as const).map((name, i) => (
            <div className="stack" key={name}>
              <strong className={["good", "warn", "bad"][i]}>
                {data.attributes[name].length} {name}
              </strong>
              {data.attributes[name].map((address) => (
                <code key={address}>{address}</code>
              ))}
            </div>
          ))}
        </div>
      )}
    </Data>
  );
}

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import {
  api,
  body,
  org,
  ref,
  rel,
  rels,
  sessionKey,
  text,
  useList,
  useOrg,
  useRead,
  when,
  type Resource,
} from "./api";
import {
  Action,
  Badge,
  CheckBox,
  CopyButton,
  Data,
  Field,
  Head,
  Managed,
  Modal,
  Panel,
  Remove,
  Select,
  Table,
  Tabs,
  choices,
} from "./ui";
import { ProjectForm } from "./workspaces";

// Rights that come from the team itself. No grant on a project or workspace shows them.
function organizationAccess(team: Resource) {
  const flags = team.attributes["organization-access"] as Record<string, unknown> | undefined;
  return ["workspaces", "projects"].flatMap((kind) =>
    flags?.["manage-" + kind] === true
      ? ["Manages all " + kind]
      : flags?.["read-" + kind] === true
        ? ["Reads all " + kind]
        : [],
  );
}
function OrganizationAccess({ team }: { team: Resource }) {
  return organizationAccess(team).map((right) => <Badge key={right} status={right} />);
}
function TeamForm({ item }: { item?: Resource }) {
  const { session } = useOrg();
  return (
    <Action
      disabled={item?.attributes["iac-managed"]}
      title={item ? "Edit team" : "New team"}
      label={
        item ? (
          "Edit"
        ) : (
          <>
            <Plus />
            New team
          </>
        )
      }
      save="Save team"
      submit={(f) =>
        api(
          item ? "/v2/teams/" + item.id : org(session) + "/teams",
          item ? "PATCH" : "POST",
          body(
            "teams",
            { name: text(f, "name"), "expected-name": item?.attributes.name },
            undefined,
            item?.id,
          ),
        )
      }
    >
      <Field name="name" label="Team name" defaultValue={item?.attributes.name} />
    </Action>
  );
}
function GroupMapping({ team }: { team: Resource }) {
  const path = "/team-bindings/" + team.id;
  const binding = useRead<{ groups: string[] }>(path);
  if (binding.error && binding.status !== 404) return <p role="alert">{binding.error}</p>;
  const groups = binding.data?.groups ?? [];
  return (
    <div className="line spread">
      <Managed managed={team.attributes["groups-managed"]} />
      <p>Access groups · {groups.join(", ") || "None"}</p>
      <Action
        label="Edit groups"
        disabled={team.attributes["groups-managed"] || (!binding.data && !binding.error)}
        title={"Access groups · " + team.attributes.name}
        submit={(f) => {
          const groups = text(f, "groups")
            .split("\n")
            .map((name) => name.trim())
            .filter(Boolean);
          return groups.length ? api(path, "PUT", { groups }) : api(path, "DELETE");
        }}
      >
        <label>
          Group names, one per line
          <textarea rows={5} name="groups" defaultValue={groups.join("\n")} />
        </label>
        <p>
          Members of these groups inherit the team’s permissions. Clear the list to remove the
          mapping.
        </p>
      </Action>
    </div>
  );
}
function Members({ team }: { team: Resource }) {
  const { session } = useOrg();
  const path = "/v2/teams/" + team.id + "/relationships/users";
  const users = useList(org(session) + "/organization-memberships");
  const members = useList(path);
  const payload = (id: string) => ({ data: [{ type: "users", id }] });
  return (
    <Panel
      title={team.attributes.name + " · Members"}
      tools={
        <Action
          label="Add member"
          disabled={team.attributes["members-managed"]}
          title="Add a team member"
          submit={(form) => api(path, "POST", payload(text(form, "user")))}
        >
          <Data result={users}>
            {(rows) => (
              <Select
                label="Member"
                name="user"
                options={rows.map((row) => [
                  rel(row, "user") ?? row.id,
                  row.attributes.email ?? row.id,
                ])}
              />
            )}
          </Data>
        </Action>
      }
    >
      {session.principal.owner && <GroupMapping team={team} />}
      <Managed managed={team.attributes["members-managed"]} editing />
      <Data result={members} empty="No members">
        {(rows) =>
          rows.map((user) => {
            const source = user.attributes["membership-source"];
            const name = user.attributes.email ?? user.id;
            const direct = source === "direct" || source === "both";
            const inherited = source === "group" || source === "both";
            return (
              <div key={user.id} className="line spread">
                <div>
                  <strong>{name}</strong>
                  <p>
                    {inherited
                      ? direct
                        ? "Direct and group access"
                        : "Inherited from an Access group"
                      : direct
                        ? "Direct member"
                        : "Membership source unavailable"}
                  </p>
                </div>
                {direct && (
                  <Action
                    disabled={team.attributes["members-managed"]}
                    label={inherited ? "Remove direct membership" : "Remove"}
                    danger
                    title={"Remove " + name + " from " + team.attributes.name + "?"}
                    submit={() => api(path, "DELETE", payload(user.id))}
                  >
                    {inherited ? (
                      <p className="warning">
                        Removing direct membership leaves group access in place. To revoke that
                        access, update the group mapping or group membership.
                      </p>
                    ) : (
                      <p>This removes the member’s direct access through this team.</p>
                    )}
                  </Action>
                )}
              </div>
            );
          })
        }
      </Data>
    </Panel>
  );
}
function GrantFields({ kind }: { kind: string }) {
  const [access, set] = useState("custom");
  const options =
    kind === "project"
      ? ["read", "write", "maintain", "admin", "custom"]
      : ["read", "plan", "write", "admin", "custom"];
  return (
    <>
      <label>
        Access
        <select name="access" value={access} onChange={(e) => set(e.target.value)}>
          {options.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
      </label>
      {access === "custom" && (
        <>
          <Select name="runs" label="Runs" options={["read", "plan", "apply"]} />
          <Select name="state" label="State" options={["none", "read-outputs", "read", "write"]} />
          <Select name="variables" label="Variables" options={["none", "read", "write"]} />
          <CheckBox name="locking" label="Lock workspaces" />
          {kind === "project" && (
            <>
              <Select
                name="settings"
                label="Project settings"
                options={["read", "update", "delete"]}
              />
              <Select name="teams" label="Team access" options={["none", "read", "manage"]} />
              <CheckBox name="create" label="Create workspaces" />
            </>
          )}
        </>
      )}
      {kind === "workspace" && (
        <>
          <CheckBox name="override" label="Override this team’s project permissions" />
          <p>An override requires permission to manage team access on the project.</p>
        </>
      )}
    </>
  );
}
function grantsFor(kind: string, f: FormData) {
  const access = text(f, "access");
  const attrs = {
    access,
    ...(kind === "workspace" ? { "override-project": f.has("override") } : {}),
  };
  if (access !== "custom") return attrs;
  const rights = {
    runs: text(f, "runs"),
    "state-versions": text(f, "state"),
    variables: text(f, "variables"),
  };
  return kind === "workspace"
    ? { ...attrs, ...rights, "workspace-locking": f.has("locking") }
    : {
        ...attrs,
        "project-access": { settings: text(f, "settings"), teams: text(f, "teams") },
        "workspace-access": { ...rights, create: f.has("create"), locking: f.has("locking") },
      };
}
function Grants({ teams }: { teams: Resource[] }) {
  const { projects, workspaces } = useOrg();
  const [target, set] = useState("");
  const kind = target.startsWith("ws-") ? "workspace" : "project";
  const type = "team-" + kind + "s";
  const path = "/v2/" + type;
  const result = useList(target ? path + "?filter[" + kind + "][id]=" + target : "");
  const wide = teams.filter((team) => organizationAccess(team).length);
  return (
    <Panel
      title="Team access"
      tools={
        <>
          <select aria-label="Access target" value={target} onChange={(e) => set(e.target.value)}>
            <option value="">Select a project or workspace</option>
            {[
              ["Projects", projects],
              ["Workspaces", workspaces],
            ].map(([name, rows]) => (
              <optgroup key={String(name)} label={String(name)}>
                {(rows as Resource[]).map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.attributes.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {target && (
            <Action
              key={target}
              label="Grant access"
              title={"Grant " + kind + " access"}
              submit={(f) =>
                api(
                  path,
                  "POST",
                  body(type, grantsFor(kind, f), {
                    [kind]: ref(kind + "s", target),
                    team: ref("teams", text(f, "team")),
                  }),
                )
              }
            >
              <strong>
                {[...projects, ...workspaces].find((row) => row.id === target)?.attributes.name}
              </strong>
              <Select name="team" label="Team" options={choices(teams)} />
              <GrantFields kind={kind} />
              <p>Read access includes state. Plan authors can read variables and secrets.</p>
            </Action>
          )}
        </>
      }
    >
      {wide.map((team) => (
        <div key={team.id} className="line spread">
          <strong>{team.attributes.name}</strong>
          <div className="row">
            <OrganizationAccess team={team} />
          </div>
        </div>
      ))}
      {target ? (
        <Data result={result} empty="No direct grants">
          {(rows) =>
            rows.map((row) => {
              const name =
                teams.find((t) => t.id === rel(row, "team"))?.attributes.name ?? rel(row, "team");
              return (
                <div key={row.id} className="line spread">
                  <strong>{name}</strong>
                  {row.attributes.access === "custom" ? (
                    <details>
                      <summary>Custom access</summary>
                      <pre>{JSON.stringify(row.attributes, null, 2)}</pre>
                    </details>
                  ) : (
                    row.attributes.access
                  )}
                  <Managed item={row} />
                  <Remove
                    disabled={row.attributes["iac-managed"]}
                    path={path + "/" + row.id}
                    label="Revoke"
                    name={name}
                  />
                </div>
              );
            })
          }
        </Data>
      ) : (
        <p className="pad">Choose a project or workspace to inspect direct grants.</p>
      )}
    </Panel>
  );
}
function OrganizationMember({ membership, teams }: { membership: Resource; teams?: Resource[] }) {
  const { session } = useOrg();
  const wide = teams?.filter(
    (team) => rels(membership, "teams").includes(team.id) && organizationAccess(team).length,
  );
  const userId = rel(membership, "user");
  const { email, status, "org-role": role } = membership.attributes;
  const editable =
    session.principal.owner &&
    userId &&
    userId !== session.principal.id &&
    (role === "member" || role === "admin");
  const label = role
    ? { owner: "Owner", admin: "Admin", member: "Member" }[role]
    : "Role unavailable";
  const promote = role === "member";
  const nextRole = promote ? "admin" : "member";
  return (
    <div className="line spread">
      <div>
        <strong>{email}</strong> <Managed item={membership} />
        <code className="sub">{userId}</code>
      </div>
      <div className="row">
        <Badge status={status === "invited" ? "Invited" : label} />
        {editable && status === "active" && (
          <Action
            disabled={membership.attributes["iac-managed"]}
            label="Change role"
            title={"Change role for " + email + "?"}
            save={promote ? "Grant admin access" : "Change to member"}
            submit={() => api("/users/" + userId + "/role", "PUT", { role: nextRole })}
          >
            {promote ? (
              <p>
                Admins can manage projects, workspaces, teams and access grants, and read the audit
                log. Only owners can change organization roles, membership and trust settings.
              </p>
            ) : (
              <>
                <p>
                  This removes organization-wide admin privileges. Access granted through team
                  memberships stays in place.
                </p>
                {!wide && <p className="warning">Team access could not be checked.</p>}
                {wide?.map((team) => (
                  <p key={team.id} className="warning">
                    Still in <strong>{team.attributes.name}</strong>:{" "}
                    {organizationAccess(team).join(", ").toLowerCase()}.
                  </p>
                ))}
              </>
            )}
          </Action>
        )}
        {editable && (
          <Action
            disabled={membership.attributes["iac-managed"]}
            label="Remove"
            danger
            title="Remove member?"
            confirm={email}
            submit={() => api("/v2/organization-memberships/" + membership.id, "DELETE")}
          >
            <p>This revokes access, tokens and team memberships for {email}.</p>
          </Action>
        )}
      </div>
    </div>
  );
}

export function Permissions({ tab = "" }: { tab?: string }) {
  const { session, projects, workspaces, loading, error } = useOrg();
  const occupied = new Set(workspaces.map((w) => w.projectId));
  const base = org(session);
  const teams = useList(base + "/teams");
  const members = useList(tab === "members" ? base + "/organization-memberships" : "");
  const [id, set] = useState("");
  const team = teams.data?.find((t) => t.id === id);
  return (
    <>
      <Head
        title="Projects & permissions"
        description="Organize workspaces and manage team access."
      />
      <Tabs
        base="/permissions"
        current={tab}
        items={{ "": "Projects", teams: "Teams", members: "Members", access: "Access" }}
      />
      {tab === "teams" ? (
        <>
          <Panel title="Teams" tools={<TeamForm />}>
            <Data result={teams} empty="No teams">
              {(rows) =>
                rows.map((row) => (
                  <div key={row.id} className="line spread">
                    <strong>
                      {row.attributes.name} <Managed item={row} />
                    </strong>
                    <div className="row">
                      <OrganizationAccess team={row} />
                      <button aria-pressed={id === row.id} onClick={() => set(row.id)}>
                        Members
                      </button>
                      <TeamForm item={row} />
                      {row.attributes.permissions?.["can-destroy"] === false ? (
                        <p>Only an owner can delete a team with active tokens or group mappings.</p>
                      ) : (
                        <Remove
                          disabled={row.attributes["iac-managed"]}
                          path={"/v2/teams/" + row.id}
                          name={row.attributes.name}
                        />
                      )}
                    </div>
                  </div>
                ))
              }
            </Data>
          </Panel>
          {team && <Members key={team.id} team={team} />}
        </>
      ) : tab === "members" ? (
        <Panel
          title="Organization members"
          tools={
            session.principal.owner && (
              <Action
                title="Add organization member"
                label="Add member"
                submit={(form) =>
                  api(
                    base + "/organization-memberships",
                    "POST",
                    body("organization-memberships", { email: text(form, "email") }),
                  )
                }
              >
                <Field name="email" type="email" label="Email" />
              </Action>
            )
          }
        >
          <Data result={members}>
            {(rows) =>
              rows.map((row) => (
                <OrganizationMember key={row.id} membership={row} teams={teams.data} />
              ))
            }
          </Data>
        </Panel>
      ) : tab === "access" ? (
        <Data result={teams} empty="Create a team before assigning access">
          {(rows) => <Grants teams={rows} />}
        </Data>
      ) : (
        <Panel title="Projects" tools={<ProjectForm />}>
          {projects.map((p) => (
            <div className="line spread" key={p.id}>
              <div>
                <Link className="strong" to={"/projects/" + p.id}>
                  {p.attributes.name}
                </Link>{" "}
                <Managed item={p} />
                <p>{p.attributes.description}</p>
              </div>
              <div className="row">
                <ProjectForm project={p} />
                {p.attributes.permissions?.["can-destroy"] &&
                  !loading &&
                  !error &&
                  !occupied.has(p.id) && (
                    <Remove
                      disabled={p.attributes["iac-managed"]}
                      name={p.attributes.name}
                      path={"/v2/projects/" + p.id}
                      payload={{ revision: p.attributes.revision }}
                    />
                  )}
              </div>
            </div>
          ))}
        </Panel>
      )}
    </>
  );
}

function localDate(daysFromNow: number) {
  const day = new Date();
  day.setDate(day.getDate() + daysFromNow);
  const pad = (n: number) => String(n).padStart(2, "0");
  return [day.getFullYear(), pad(day.getMonth() + 1), pad(day.getDate())].join("-");
}

// A newly issued token cannot be fetched again. Keep just this result above
// disposable snapshots, bound to its original page, principal and privileges.
type Issue = { path: string; issuer: string; subject: string; value?: string };
const TokenContext = createContext<{
  connected: boolean;
  path: string;
  issue?: Issue;
  setIssue: React.Dispatch<React.SetStateAction<Issue | undefined>>;
} | null>(null);

export function TokenScope({ connected, children }: { connected: boolean; children: ReactNode }) {
  const path = useLocation({ select: (l) => l.pathname });
  const [issue, setIssue] = useState<Issue>();
  useEffect(() => {
    if (!issue) return;
    const clear = () => setIssue(undefined);
    if (issue.path !== path) return clear();
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, [issue, path]);
  return <TokenContext value={{ connected, path, issue, setIssue }}>{children}</TokenContext>;
}

export function Tokens() {
  const { session } = useOrg();
  const { connected, path: page, issue, setIssue } = useContext(TokenContext)!;
  const issuer = sessionKey(session);
  const current = issue?.path === page && issue.issuer === issuer ? issue : undefined;
  const base = org(session);
  const admin = session.principal.orgRole === "admin";
  const shared = session.principal.owner || admin;
  const teams = useList(shared ? base + "/teams" : "");
  // An admin can revoke the owner's tokens and shared tokens, but not create any.
  const members = useList(admin ? base + "/organization-memberships" : "");
  const owner = members.data?.find((m) => m.attributes["org-role"] === "owner");
  const ownerId = rel(owner, "user");
  const [subject, set] = useState(current?.subject ?? "user");
  const single = subject === "org";
  const personal = !single && !subject.startsWith("team-");
  const path = single
    ? base + "/authentication-token"
    : "/v2/" +
      (personal
        ? "users/" + (subject === "user" ? session.principal.id : subject)
        : "teams/" + subject) +
      "/authentication-tokens";
  const tokens = useList(single ? "" : path);
  const orgToken = useRead(single ? path : "");
  const denied = (single ? orgToken : tokens).status === 403;
  const token = connected && !denied && current?.value;
  useEffect(() => {
    if (issue && (!current || denied)) setIssue(undefined);
  }, [issue, current, denied, setIssue]);
  return (
    <>
      <Head
        title="API tokens"
        description="Configuration saved with an API token becomes read-only in the dashboard, even when a script uses your personal token."
      />
      {!connected && <p role="status">Waiting for your session to reconnect.</p>}
      <Panel
        title="Tokens"
        tools={
          <>
            {shared && (
              <select
                aria-label="Token owner"
                value={subject}
                disabled={!!current}
                onChange={(e) => set(e.target.value)}
              >
                <option value="user">Personal</option>
                {ownerId && <option value={ownerId}>Owner · {owner?.attributes.email}</option>}
                <option value="org">Organization</option>
                {teams.data?.map((t) => (
                  <option key={t.id} value={t.id}>
                    Team · {t.attributes.name}
                  </option>
                ))}
              </select>
            )}
            {(!admin || subject === "user") && (
              <Action
                primary
                disabled={!connected || !!current || denied}
                label={single ? "Replace token" : "New token"}
                title={single ? "Replace organization token" : "Create token"}
                confirm={single ? session.organization : undefined}
                submit={async (form) => {
                  const request = { path: page, issuer, subject };
                  setIssue(request);
                  let value: string | undefined;
                  try {
                    const { data } = await api(
                      path,
                      "POST",
                      body("authentication-tokens", {
                        description: text(form, "description"),
                        "expired-at": new Date(text(form, "expires") + "T00:00:00").toISOString(),
                        "manage-tokens": form.has("manage"),
                      }),
                    );
                    value = data.attributes.token;
                  } finally {
                    // A late response must not restore a dismissed or revoked result.
                    setIssue((active) =>
                      active === request ? (value ? { ...request, value } : undefined) : active,
                    );
                  }
                }}
              >
                {single ? (
                  <p>Replacing this token immediately revokes the previous credential.</p>
                ) : (
                  <Field name="description" label="Description" />
                )}
                <Field
                  type="date"
                  name="expires"
                  label="Expires at local midnight"
                  min={localDate(1)}
                  max={subject === "user" ? localDate(90) : undefined}
                  defaultValue={localDate(30)}
                />
                {session.principal.owner && subject === "user" && (
                  <CheckBox
                    name="manage"
                    label="Allow management of team and organization tokens"
                  />
                )}
              </Action>
            )}
          </>
        }
      >
        <Data
          result={
            single
              ? orgToken.status === 404
                ? { data: [] }
                : { data: orgToken.data ? [orgToken.data.data] : undefined, error: orgToken.error }
              : tokens
          }
          empty="No active tokens"
        >
          {(rows) => (
            <Table headers={["Description", "Created", "Last used", "Expires", "Actions"]}>
              {rows.map((row) => {
                const description = row.attributes.description ?? row.id;
                const showId = personal && description !== row.id;
                return (
                  <tr key={row.id}>
                    <td>
                      {description}
                      {showId && (
                        <p>
                          <code>{row.id}</code>
                        </p>
                      )}
                    </td>
                    <td>{when(row.attributes["created-at"])}</td>
                    <td>{when(row.attributes["last-used-at"] as string)}</td>
                    <td>{when(row.attributes["expired-at"])}</td>
                    <td>
                      <Remove
                        path={single ? path : "/v2/authentication-tokens/" + row.id}
                        name={showId ? `${description} (${row.id})` : description}
                        label="Revoke"
                      />
                    </td>
                  </tr>
                );
              })}
            </Table>
          )}
        </Data>
      </Panel>
      {token && (
        <Modal title="Token created" close={() => setIssue(undefined)}>
          <div className="pad stack">
            <p>Store this value securely. It will only appear once.</p>
            <code>{token}</code>
            <CopyButton value={token} />
          </div>
        </Modal>
      )}
    </>
  );
}

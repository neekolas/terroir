import { events, scopes, type Policy, type evaluateGitHubOidcTrust } from "@terroir-infra/oidc";
import { useEffect, useRef, useState } from "react";
import { api, message, rel, text, useOrg, useRead, type Resource } from "./api";
import {
  Action,
  Managed,
  Badge,
  CheckBox,
  Data,
  Field,
  Modal,
  Panel,
  Remove,
  Select,
  choices,
} from "./ui";

type Rule = Policy & { managed?: boolean };
const rulesPath = "/github-oidc-trust-rules";
export const useGitHubRules = () => useRead<Rule[]>(rulesPath);
export const denials: Record<string, string> = {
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
      disabled={rule?.managed}
      title={rule ? "Edit caller" : "Allow caller"}
      label={rule ? "Edit" : "Allow caller"}
      primary={!rule}
      save="Save rule"
      submit={(f) => {
        const workspaceId = workspace?.id ?? text(f, "workspace");
        const projectId = text(f, "project");
        if (!workspaceId && !projectId) throw new Error("Select a workspace, a project, or both.");
        if (!f.has("event")) throw new Error("Select at least one GitHub event.");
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
      <Field
        name="environment"
        optional
        label="Environment"
        defaultValue={rule?.environment ?? ""}
      />
      <fieldset className="row">
        <legend>Allowed events</legend>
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
      </fieldset>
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

type Decision = ReturnType<typeof evaluateGitHubOidcTrust>;

const mismatchLabels: Record<string, string> = {
  disabled: "Rule disabled",
  scope: "Different workspace or project",
  event: "Event not allowed",
  repository: "Repository name, repository ID or owner ID differs",
  workflow: "Workflow ref differs",
  ref: "Git ref differs",
  environment: "Environment differs",
};

function ClaimResult({ result, rules }: { result: Decision; rules: Rule[] }) {
  const names = new Map(rules.map((r) => [r.id, r.name]));
  return (
    <>
      <p role="status">
        {result.matched ? (
          <>
            <strong className="good">Access allowed</strong> · {result.matched_rule.name}
            <br />
            {result.granted_permission} · {result.effective_ttl_seconds} seconds
          </>
        ) : (
          <>
            <strong className="bad">Access denied</strong> ·{" "}
            {denials[result.reason] ?? result.reason}
          </>
        )}
      </p>
      {!result.matched && result.reason === "invalid_claims" ? (
        <p>
          Fill in all seven fields. Use strings for both IDs and a full workflow ref under the
          repository.
        </p>
      ) : (
        !result.matched &&
        result.diagnostics.map(({ rule_id, mismatch }) => (
          <p key={rule_id}>
            <strong>{names.get(rule_id) ?? rule_id}</strong> ·{" "}
            {mismatch ? (mismatchLabels[mismatch] ?? mismatch) : "Conditions match"}
          </p>
        ))
      )}
      <details>
        <summary>Policy response</summary>
        <pre tabIndex={0} aria-label="Policy response JSON">
          {JSON.stringify(result, null, 2)}
        </pre>
      </details>
    </>
  );
}

function decodedClaims(raw: string) {
  const hint = "Enter decoded claims as a JSON object.";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(hint);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(hint);
  return value;
}

function TestClaims({
  targets,
  rules,
  close,
}: {
  targets: Resource[];
  rules: Rule[];
  close: () => void;
}) {
  const [result, setResult] = useState<Decision | "pending" | { error: string }>();
  const report = useRef<HTMLDivElement>(null);
  const busy = result === "pending";
  useEffect(() => {
    if (result && result !== "pending") report.current?.scrollIntoView({ block: "nearest" });
  }, [result]);
  return (
    <Modal title="Test GitHub claims" close={close}>
      <form
        autoComplete="off"
        aria-busy={busy}
        onChange={() => setResult(undefined)}
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          const f = new FormData(event.currentTarget);
          try {
            const claims = decodedClaims(text(f, "claims"));
            setResult("pending");
            setResult(
              await api<Decision>(rulesPath + "/test", "POST", {
                workspace_id: text(f, "ws"),
                requested_permission: text(f, "scope"),
                requested_ttl_seconds: 900,
                claims,
              }),
            );
          } catch (e) {
            setResult({ error: message(e) });
          }
        }}
      >
        <div className="form-body">
          <fieldset className="pad stack" disabled={busy}>
            <div className="columns">
              <Select name="ws" label="Workspace" options={choices(targets)} />
              <Select name="scope" label="Requested permission" options={scopes} />
            </div>
            <p>
              Use decoded claims only. Never paste a signed token. This test checks saved rules
              without verifying a signature or issuing credentials.
            </p>
            <label>
              Decoded claims (JSON)
              <textarea
                className="mono"
                name="claims"
                rows={10}
                spellCheck={false}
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
              Include <code>environment</code> and <code>job_workflow_ref</code> if present.
            </p>
          </fieldset>
          {result && result !== "pending" && (
            <div ref={report} className="line stack">
              {"error" in result ? (
                <p role="alert" className="bad">
                  {result.error}
                </p>
              ) : (
                <ClaimResult result={result} rules={rules} />
              )}
            </div>
          )}
        </div>
        <footer className="row">
          <button type="button" onClick={close}>
            Done
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Checking…" : "Test claims"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function GitHubCallers({
  workspace,
  rules,
}: {
  workspace?: Resource;
  rules: ReturnType<typeof useGitHubRules>;
}) {
  const { projects, workspaces } = useOrg();
  const [testing, setTesting] = useState(false);
  const targets = workspace ? [workspace] : workspaces;
  const visible = workspace
    ? rules.data?.filter(
        (r) =>
          r.workspace_id === workspace.id ||
          (!r.workspace_id && r.project_id === rel(workspace, "project")),
      )
    : rules.data;
  return (
    <Panel
      title="GitHub Actions callers"
      tools={
        <>
          <button type="button" disabled={!targets.length} onClick={() => setTesting(true)}>
            Test claims
          </button>
          {testing && (
            <TestClaims
              targets={targets}
              rules={rules.data ?? []}
              close={() => setTesting(false)}
            />
          )}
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
                  {r.name} <Managed managed={r.managed} />{" "}
                  <Badge status={r.enabled ? "Enabled" : "Disabled"} />
                </h2>
                {(!workspace || r.workspace_id === workspace.id) && (
                  <div className="row">
                    <Caller workspace={workspace} rule={r} />
                    <Remove
                      disabled={r.managed}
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
                  ? (workspace && !r.workspace_id ? "Inherited from project · " : "Project · ") +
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
  );
}

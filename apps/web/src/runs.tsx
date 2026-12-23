import { LogStream } from "./log-stream";
import { displayAddress } from "@terroir-infra/domain";
import { PlanReview } from "./plan";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, Play, Terminal } from "lucide-react";
import {
  api,
  body,
  matches,
  org,
  ref,
  rel,
  text,
  useOrg,
  useRead,
  when,
  ws,
  type Actor,
  type Envelope,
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
  Panel,
  Reason,
  SearchBox,
  Select,
  Table,
} from "./ui";

export function queueAction(
  item: Resource,
  navigate: ReturnType<typeof useNavigate>,
): ActionProps | undefined {
  if (
    item.attributes["execution-mode"] !== "remote" ||
    !item.attributes.permissions?.["can-queue-run"]
  )
    return;
  const options: [string, string][] = [];
  if (item.attributes["speculative-enabled"] !== false) options.push(["plan", "Plan only"]);
  if (item.attributes.permissions?.["can-queue-apply"]) {
    options.push(
      ["apply", "Plan and request approval"],
      ["refresh", "Refresh state with approval"],
    );
    if (item.attributes["allow-destroy-plan"]) options.push(["destroy", "Destroy with approval"]);
  }
  if (!options.length) return;
  let key: string | undefined;
  return {
    primary: true,
    label: (
      <>
        <Play />
        Queue run
      </>
    ),
    title: "Queue run · " + item.attributes.name,
    submit: async (f) => {
      const mode = text(f, "mode");
      const { data } = await api(
        "/v2/runs",
        "POST",
        body(
          "runs",
          {
            message: text(f, "message"),
            "plan-only": mode === "plan",
            "refresh-only": mode === "refresh",
            "is-destroy": mode === "destroy",
            "auto-apply": false,
          },
          { workspace: ref("workspaces", item.id) },
        ),
        { key: (key ??= crypto.randomUUID()) },
      );
      await navigate({ to: "/workspaces/" + item.id + "/runs/" + data.id });
    },
    children: (
      <>
        <p>
          Use the last committed configuration. If this workspace has no configuration, start a run
          from Terraform first.
        </p>
        <Select label="Run type" name="mode" options={options} />
        <Field label="Message" name="message" defaultValue="Manual run" />
      </>
    ),
  };
}
export function RunList({ workspace, recent }: { workspace?: Resource; recent?: boolean }) {
  const { session, workspaces } = useOrg();
  const [page, setPage] = useState(1);
  const [search, change] = useState("");
  const runs = useRead<Envelope<Resource[]>>(
    (workspace ? ws(workspace.id) : org(session)) +
      "/runs?page[size]=" +
      (recent ? 5 : 30) +
      "&page[number]=" +
      page,
    false,
    10000,
  );
  const next = runs.data?.meta?.pagination?.["next-page"];
  return (
    <>
      {!workspace && <Head title="Runs" description="Remote plans and applies across workspaces" />}
      <Panel
        title={recent ? "Recent runs" : "Run history"}
        tools={
          recent && workspace ? (
            <Link to={"/workspaces/" + workspace.id + "/runs"}>View all →</Link>
          ) : (
            <SearchBox label="Filter this page" value={search} change={change} />
          )
        }
      >
        <Data result={runs}>
          {({ data }) =>
            !data.length ? (
              <p className="pad">
                No runs yet. Run Terraform from your working directory to get started.
              </p>
            ) : (
              <Table
                headers={["Run", "Status", ...(workspace ? [] : ["Workspace"]), "Type", "Created"]}
              >
                {data
                  .filter((r) =>
                    matches(
                      search,
                      r.id,
                      r.attributes.message,
                      r.attributes.status,
                      rel(r, "workspace"),
                    ),
                  )
                  .map((run) => {
                    const a = run.attributes,
                      id = workspace?.id ?? rel(run, "workspace");
                    return (
                      <tr key={run.id}>
                        <td>
                          <Link to={"/workspaces/" + id + "/runs/" + run.id} className="strong">
                            {a.message || "Terraform run"}
                          </Link>
                          <code className="sub">{run.id}</code>
                        </td>
                        <td>
                          <Badge status={a.status} />
                        </td>
                        {!workspace && (
                          <td>{workspaces.find((w) => w.id === id)?.attributes.name ?? id}</td>
                        )}
                        <td>
                          {a["is-destroy"]
                            ? "Destroy"
                            : a["plan-only"]
                              ? "Plan only"
                              : a["refresh-only"]
                                ? "Refresh"
                                : "Plan & apply"}
                        </td>
                        <td>{when(a["created-at"])}</td>
                      </tr>
                    );
                  })}
              </Table>
            )
          }
        </Data>
        {!recent && (page > 1 || next) && (
          <footer className="row">
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </button>
            Page {page}
            <button disabled={!next} onClick={() => next && setPage(next)}>
              Next
            </button>
          </footer>
        )}
      </Panel>
    </>
  );
}

function Recovery({
  workspace,
  run,
  recovery,
}: {
  workspace: Resource;
  run: Resource;
  recovery: NonNullable<Resource["attributes"]["recovery"]>;
}) {
  const navigate = useNavigate();
  const { headId, receiptId, retryId, reconciled, expiresAt } = recovery;
  const path = "/workspaces/" + workspace.id;
  const consent = (
    <>
      {!recovery.stopped && (
        <p>
          This action attempts to stop the previous executor. Recovery can proceed only after the
          executor has stopped.
        </p>
      )}
      <Reason />
      <CheckBox
        name="ack"
        label="I accept the risk of untracked or duplicate resources and outstanding credentials."
        required
      />
    </>
  );
  const request = (form: FormData) => ({
    reason: text(form, "reason"),
    acknowledge: form.has("ack"),
    headId,
  });
  return (
    <Panel title={reconciled ? "Apply reconciled" : "Uncertain apply"}>
      <div className="stack pad">
        {reconciled ? (
          <p>
            This incident no longer blocks the run queue. Review the latest state and a fresh plan
            before applying further changes.
          </p>
        ) : (
          <p className="warning">
            Resources may have changed since the last saved checkpoint. Credentials may still be
            valid. Check your cloud inventory and inspect staged state before proceeding.
          </p>
        )}
        <code>
          Attempt {receiptId}
          <br />
          Checkpoint {headId ?? "None"}
        </code>
        {expiresAt && <p>Last credential expiry · {when(new Date(expiresAt).toISOString())}</p>}
        <div className="row">
          <Link to={path + "/state"}>Inspect state</Link>
          {reconciled ? null : retryId ? (
            <Link to={path + "/runs/" + retryId}>Open retry</Link>
          ) : run.attributes.permissions?.["can-recover"] ? (
            <>
              <Action
                label="Retry with fresh plan"
                title="Retry uncertain apply"
                danger
                confirm={workspace.attributes.name}
                submit={async (form) => {
                  const { data } = await api(
                    "/v2/runs/" + run.id + "/actions/retry",
                    "POST",
                    request(form),
                  );
                  await navigate({ to: path + "/runs/" + data.id });
                }}
              >
                <p>
                  This queues a fresh plan using the interrupted run’s configuration. Review it
                  before applying.
                </p>
                {consent}
              </Action>
              <Action
                label="Reconcile without retry"
                title="Reopen the workspace without retrying?"
                danger
                confirm={workspace.attributes.name}
                submit={(form) =>
                  api(ws(workspace.id) + "/actions/reconcile", "POST", {
                    ...request(form),
                    receiptId,
                  })
                }
              >
                <p className="warning">
                  This unblocks the run queue immediately. It leaves saved state unchanged and skips
                  rerunning this configuration. Repair any missing state and review a fresh plan
                  before applying.
                </p>
                {consent}
              </Action>
            </>
          ) : (
            <p>Only an authorized administrator can resolve this incident.</p>
          )}
        </div>
      </div>
    </Panel>
  );
}
const decided: Record<string, string> = {
  confirmed: "Approved",
  discard: "Discarded",
  cancel: "Canceled",
  "force-cancel": "Force canceled",
};
// An agent chooses its own name, so set it apart from the sentence.
const by = ({ name, agent }: Actor) => (
  <>
    {" by " + name}
    {agent && (
      <>
        , through an agent (<code>{agent}</code>)
      </>
    )}
  </>
);
export function RunDetail({ workspace, id }: { workspace: Resource; id: string }) {
  const result = useRead("/v2/runs/" + id + "?include=plan,apply", false, 4000);
  const [phase, setPhase] = useState<string>();
  return (
    <Data result={result}>
      {({ data: run, included }) => {
        if (rel(run, "workspace") !== workspace.id)
          return <p>Run unavailable in this workspace.</p>;
        const a = run.attributes,
          actions = a.actions,
          base = "/v2/runs/" + id + "/actions/";
        const plan = included?.find((r) => r.id === rel(run, "plan"));
        const apply = included?.find((r) => r.id === rel(run, "apply"));
        // An apply resource exists before execution. On a terminal error
        // or cancellation only a start timestamp distinguishes the phases.
        const timestamps = apply?.attributes["status-timestamps"];
        const started =
          timestamps &&
          typeof timestamps === "object" &&
          "started-at" in timestamps &&
          typeof timestamps["started-at"] === "string";
        const current =
          phase ??
          (apply && (started || ["applying", "applied", "apply_queued"].includes(a.status ?? ""))
            ? "apply"
            : "plan");
        const source = current === "plan" ? plan : apply;
        const incomplete = source?.attributes["logs-incomplete"] ?? a["logs-incomplete"] ?? false;
        const canApply = a.permissions?.["can-apply"];
        const deadline = a["decision-deadline"];
        const expired = deadline && Date.parse(deadline) <= Date.now();
        const drift = a["drifted-resources"];
        const driftCount = a["drifted-resource-count"];
        const commentRequired = a["approval-required-comment"] === true;
        const recovery = a.recovery;
        return (
          <>
            <Panel
              title={
                <>
                  {a.message || "Terraform run"} <Badge status={a.status} />
                </>
              }
              tools={
                <>
                  {a.permissions?.["can-cancel"] && actions?.["is-cancelable"] && (
                    <Action
                      label="Cancel run"
                      title="Cancel this run?"
                      submit={() => api(base + "cancel", "POST", {})}
                    >
                      <p>Ask Terraform to stop and persist any changes it has made.</p>
                    </Action>
                  )}
                  {a.permissions?.["can-force-cancel"] && actions?.["is-force-cancelable"] && (
                    <Action
                      danger
                      label="Force cancel"
                      confirm={workspace.attributes.name}
                      title="Force cancel this run?"
                      submit={() => api(base + "force-cancel", "POST", {})}
                    >
                      <p>
                        Stopping Terraform immediately can leave untracked resources. Check the last
                        checkpoint and reconcile state before continuing.
                      </p>
                    </Action>
                  )}
                  {canApply && actions?.["is-discardable"] && (
                    <Action
                      label="Discard"
                      danger
                      title="Discard this plan?"
                      submit={() => api(base + "discard", "POST", {})}
                    >
                      <p>This plan can no longer be applied.</p>
                    </Action>
                  )}
                  {canApply && !expired && actions?.["is-confirmable"] && (
                    <Action
                      label="Confirm & apply"
                      primary
                      title={"Apply changes to " + workspace.attributes.name + "?"}
                      confirm={a["is-destroy"] ? workspace.attributes.name : undefined}
                      submit={(form) =>
                        api(base + "apply", "POST", {
                          comment: text(form, "comment"),
                          ...(form.has("manageTokens") && { "manage-tokens": true }),
                        })
                      }
                    >
                      <code>{id}</code>
                      {plan && <Summary plan={plan} />}
                      <p>
                        Review this plan before approving. Applying changes can destroy resources.
                      </p>
                      {deadline && <p>Decide by {when(deadline)}.</p>}
                      {a.permissions?.["can-delegate-token-management"] && (
                        <>
                          <CheckBox
                            name="manageTokens"
                            label="Allow this apply to manage team and organization tokens"
                          />
                          <p>Enable only for token changes. Terraform saves new tokens in state.</p>
                        </>
                      )}
                      <Field
                        label={commentRequired ? "Approval comment" : "Approval comment (optional)"}
                        name="comment"
                        optional={!commentRequired}
                        maxLength={2048}
                        pattern=".*\S.*"
                      />
                    </Action>
                  )}
                </>
              }
            >
              <div className="pad spread">
                <div>
                  <code>{id}</code>
                  <p>
                    Created {when(a["created-at"])}
                    {a["started-by"] && by(a["started-by"])}
                  </p>
                  {a.decisions?.map((decision, index) => (
                    <p key={index}>
                      {decided[decision.action]}
                      {by(decision.by)}
                      {decision.comment && ": " + decision.comment}
                    </p>
                  ))}
                  {deadline && (
                    <p className={expired ? "bad" : undefined}>
                      {expired ? "Decision expired" : "Decide by"} {when(deadline)}
                    </p>
                  )}
                </div>
                {plan && <Summary plan={plan} />}
              </div>
              {plan && workspace.attributes.permissions?.["can-read-state-versions"] && (
                <PlanReview plan={plan} />
              )}
            </Panel>
            {recovery && <Recovery workspace={workspace} run={run} recovery={recovery} />}
            {driftCount !== undefined && driftCount > 0 && (
              <Panel title={"Resource drift · " + driftCount}>
                {drift?.length ? (
                  <>
                    <Table headers={["Address", "Type", "Changes"]}>
                      {drift.map((resource, index) => (
                        <tr key={index}>
                          <td>
                            <code>{displayAddress(resource.address)}</code>
                          </td>
                          <td>{resource.type}</td>
                          <td>{resource.actions.join(", ")}</td>
                        </tr>
                      ))}
                    </Table>
                    {drift.length < driftCount && (
                      <p className="pad">
                        Showing {drift.length} of {driftCount} resources.
                      </p>
                    )}
                  </>
                ) : (
                  <p className="pad">Details unavailable.</p>
                )}
              </Panel>
            )}
            <Panel
              title={
                <>
                  <Terminal />
                  Run console
                </>
              }
              tools={["plan", "apply"].map((key) => (
                <button
                  key={key}
                  disabled={key === "apply" && !apply}
                  aria-pressed={current === key}
                  onClick={() => setPhase(key)}
                >
                  {key === "plan" ? "Plan" : "Apply"}
                </button>
              ))}
            >
              {(incomplete || a["logs-incomplete"]) && (
                <p className="warning" role="alert">
                  Some log output is missing. Verify the result and state before taking further
                  action.
                </p>
              )}
              {source && !source.attributes["log-read-url"] ? (
                <p className="pad">Logs have expired or are unavailable.</p>
              ) : source ? (
                <Console
                  key={source.id}
                  runId={run.id}
                  phase={current}
                  source={source}
                  incomplete={incomplete}
                />
              ) : (
                <p className="pad">Waiting for logs…</p>
              )}
            </Panel>
          </>
        );
      }}
    </Data>
  );
}
function Summary({ plan }: { plan: Resource }) {
  return (
    <div className="row mono">
      {(["additions", "changes", "destructions", "replacements", "imports"] as const).map(
        (kind, i) => {
          const n = plan.attributes["resource-" + kind];
          return typeof n === "number" && (i < 3 || n > 0) ? (
            <span key={kind} className={["good", "warn", "bad", "info", "info"][i]}>
              {["+", "~", "−", "±", "↓"][i]}
              {n} {["add", "change", "destroy", "replace", "import"][i]}
            </span>
          ) : null;
        },
      )}
    </div>
  );
}

// Parse SGR as text and spans. Never turn Terraform or provider output into HTML.
// oxlint-disable-next-line no-control-regex -- Match the ANSI escape introducer only.
const sgr = /\x1b\[([\d;]*)m/g;
function ansi(line: string) {
  const parts = line.split(sgr);
  let tone = "",
    bold = false;
  return parts.map((part, i) => {
    if (i % 2) {
      for (const command of part.split(";").map(Number)) {
        if (command === 0 || command === 39) tone = "";
        if (command === 0 || command === 22) bold = false;
        if (command === 1) bold = true;
        if (command >= 30 && command <= 37) tone = "ansi" + command;
      }
      return null;
    }
    return (
      <span key={i} className={tone + (bold ? " bold" : "")}>
        {part}
      </span>
    );
  });
}
function Console({
  runId,
  phase,
  source,
  incomplete,
}: {
  runId: string;
  phase: string;
  source: Resource;
  incomplete: boolean;
}) {
  const [lines, setLines] = useState<string[]>([]);
  const [done, finish] = useState(false);
  const [reconnecting, reconnect] = useState(false);
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [follow, setFollow] = useState(true);
  const [query, change] = useState("");
  const [match, setMatch] = useState<number | "missing" | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const lastScroll = useRef(0);
  const url = useRef(source.attributes["log-read-url"]);
  url.current = source.attributes["log-read-url"];
  const available = !!url.current;
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    const stream = new LogStream();
    let timer: number,
      socket: WebSocket | undefined,
      reconnects = 0,
      retries = 0;
    fail("");
    reconnect(false);
    finish(false);
    setMatch(null);
    setLines([]);

    function unavailable() {
      controller.abort();
      clearTimeout(timer);
      socket?.close();
      reconnect(false);
      setMatch(null);
      setLines([]);
      fail("Log unavailable. Check your access or the retention period.");
    }

    function receive(bytes: Uint8Array) {
      const chunk = stream.receive(bytes);
      reconnect(false);
      if (chunk) {
        setLines((previous) =>
          previous.slice(0, -1).concat(((previous.at(-1) ?? "") + chunk).split("\n")),
        );
      }
      if (stream.done) {
        clearTimeout(timer);
        finish(true);
      }
    }

    async function poll() {
      try {
        const link = new URL(url.current!, location.origin);
        if (link.origin !== location.origin || !link.pathname.startsWith("/signed/"))
          throw new Error();
        link.searchParams.set("offset", String(stream.offset));
        link.searchParams.set("limit", "65536");
        const res = await fetch(link, {
          signal: controller.signal,
          cache: "no-store",
          redirect: "error",
          credentials: "omit",
        });
        if (res.status === 429 || res.status >= 500) throw new TypeError();
        if (!res.ok) throw new Error();
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (controller.signal.aborted) return;
        receive(bytes);
        retries = 0;
        if (!stream.done) timer = window.setTimeout(poll, bytes.length ? 0 : 900);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof TypeError && retries < 4) {
          reconnect(true);
          timer = window.setTimeout(poll, 500 * 2 ** retries++);
        } else unavailable();
      }
    }

    function connect() {
      const path = "/ws/runs/" + runId + "/" + phase + "?offset=" + stream.offset;
      let ws: WebSocket;
      try {
        socket = ws = new WebSocket(path);
      } catch {
        void poll();
        return;
      }
      ws.binaryType = "arraybuffer";
      function disconnected() {
        if (controller.signal.aborted || stream.done || socket !== ws) return;
        socket = undefined;
        clearTimeout(timer);
        ws.close();
        reconnect(true);
        // Keep both the decoder and the committed byte offset across
        // transports. Only one socket or HTTP reader can advance the cursor.
        if (reconnects++ < 2) timer = window.setTimeout(connect, 500 * reconnects);
        else void poll();
      }
      function heartbeat() {
        clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) return disconnected();
          ws.send("ping");
          timer = window.setTimeout(disconnected, 15000);
        }, 15000);
      }
      timer = window.setTimeout(disconnected, 15000);
      ws.onopen = () => {
        if (controller.signal.aborted || socket !== ws) return;
        reconnect(false);
        heartbeat();
      };
      ws.onmessage = (event) => {
        if (controller.signal.aborted || socket !== ws) return;
        heartbeat();
        if (event.data === "pong") return;
        try {
          if (!(event.data instanceof ArrayBuffer)) throw new Error();
          receive(new Uint8Array(event.data));
          if (!stream.done && ws.readyState === WebSocket.OPEN) ws.send(String(stream.offset));
        } catch {
          unavailable();
        }
      };
      ws.onclose = (event) => {
        if (controller.signal.aborted || socket !== ws) return;
        if (event.code === 4003) unavailable();
        else disconnected();
      };
    }
    connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
      socket?.close();
    };
  }, [runId, phase, attempt, available]);
  const viewer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 21,
    overscan: 12,
  });
  useEffect(() => {
    if (follow && lines.length) viewer.scrollToIndex(lines.length - 1, { align: "end" });
  }, [lines, follow, viewer]);
  function find(q: string) {
    const previous = q === query && typeof match === "number" ? match : -1;
    change(q);
    for (let step = 1; step <= lines.length; step++) {
      const target = (previous + step) % lines.length;
      if (matches(q, lines[target].replace(sgr, ""))) {
        setFollow(false);
        setMatch(target);
        viewer.scrollToIndex(target, { align: "center" });
        return;
      }
    }
    setMatch("missing");
  }
  return (
    <>
      <form
        className="toolbar row"
        onSubmit={(event) => {
          event.preventDefault();
          if (query.trim()) find(query);
        }}
      >
        <SearchBox
          label="Search log"
          value={query}
          change={(q) => {
            change(q);
            setMatch(null);
          }}
        />
        <button type="submit" disabled={!query.trim()}>
          Next
        </button>
        <button type="button" onClick={() => find("Error:")}>
          Jump to error
        </button>
        <button type="button" aria-pressed={follow} onClick={() => setFollow(!follow)}>
          <ArrowDown />
          Follow
        </button>
        <small role="status">
          {reconnecting
            ? "Reconnecting"
            : done
              ? incomplete
                ? "Incomplete"
                : "Complete"
              : error
                ? "Disconnected"
                : lines.length
                  ? "Streaming"
                  : "Waiting for output"}
          {match === "missing" ? " · No matches" : match !== null && " · Line " + (match + 1)}
        </small>
      </form>
      {error && (
        <div className="pad spread">
          <p role="alert">{error}</p>
          <button onClick={() => retry(attempt + 1)}>Reload log</button>
        </div>
      )}
      <div
        className="console"
        ref={scroll}
        tabIndex={0}
        role="region"
        aria-label="Terraform log"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollTop < lastScroll.current) setFollow(false);
          lastScroll.current = el.scrollTop;
        }}
      >
        <div style={{ height: viewer.getTotalSize(), position: "relative" }}>
          {viewer.getVirtualItems().map((row) => (
            <div
              key={row.key}
              className={"logLine" + (row.index === match ? " found" : "")}
              style={{ transform: "translateY(" + row.start + "px)" }}
            >
              <i>{row.index + 1}</i>
              {ansi(lines[row.index])}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

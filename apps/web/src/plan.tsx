import { useEffect, useState } from "react";
import { plannedChanges, type PlannedChange } from "@terroir-infra/domain";
import { ChevronDown, ChevronRight } from "lucide-react";
import { matches, refresh, type Resource } from "./api";
import { SearchBox, Table } from "./ui";

// Never keep the response or signed URL in component state.
const unsupported =
  "This plan can’t be displayed safely here. Review it in Terraform before applying.";
const unavailable = "The saved plan has expired or is unavailable.";
const pending = "Changes will be available when planning finishes.";

async function readPlan(id: string, signal: AbortSignal) {
  const path = "/plans/" + encodeURIComponent(id) + "/json-output-redacted";
  const response = await fetch("/api/internal/v2" + path, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    mode: "same-origin",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  if (response.status === 401 || response.status === 403) {
    refresh();
    return "Access changed or the link expired. Check your access and try again.";
  }
  if (response.status === 404 || response.status === 410) return unavailable;
  if (response.status === 202 || response.status === 409) return pending;
  if (response.status === 413)
    return "This plan is too large to review here. Review it in Terraform.";
  if (response.status === 422) return unsupported;
  if (!response.ok) throw Error();
  if (!response.redirected) return unsupported;
  const location = new URL(response.url);
  if (
    location.origin !== window.location.origin ||
    !location.pathname.startsWith("/signed/") ||
    !location.pathname.endsWith(path) ||
    !response.headers.get("content-type")?.startsWith("application/json")
  )
    return unsupported;
  try {
    return plannedChanges(await response.json());
  } catch {
    return unsupported;
  }
}

const pageSize = 8;
function Changes({ id }: { id: string }) {
  const [result, set] = useState<PlannedChange[] | string>();
  const [page, select] = useState(0);
  const [query, change] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void readPlan(id, controller.signal)
      .catch(() => "Couldn’t load the plan. Close and reopen this view to try again.")
      .then((next) => {
        if (!controller.signal.aborted) set(next);
      });
    return () => controller.abort();
  }, [id]);
  if (!result)
    return (
      <p className="line" role="status">
        Loading changes…
      </p>
    );
  if (typeof result === "string")
    return (
      <p className="line warning" role="alert">
        {result}
      </p>
    );
  if (!result.length)
    return (
      <p className="line" role="status">
        No changes in this plan.
      </p>
    );
  const rows = query
    ? result.filter((r) =>
        matches(query, r.address, r.movedFrom, r.action, r.attributes.join(", ")),
      )
    : result;
  const start = page * pageSize;
  return (
    <>
      {result.length > pageSize && (
        <div className="toolbar spread">
          <SearchBox
            label="Filter changes"
            value={query}
            change={(q) => {
              change(q);
              select(0);
            }}
          />
          <div className="row">
            <span role="status">
              {rows.length
                ? start + 1 + "–" + Math.min(start + pageSize, rows.length) + " of " + rows.length
                : "No matches"}
            </span>
            <button disabled={!page} onClick={() => select(page - 1)}>
              Previous
            </button>
            <button disabled={start + pageSize >= rows.length} onClick={() => select(page + 1)}>
              Next
            </button>
          </div>
        </div>
      )}
      {!!rows.length && (
        <Table headers={["Resource or output", "Action", "Changed attributes"]}>
          {rows.slice(start, start + pageSize).map((entry, index) => (
            <tr key={index}>
              <td>
                <code className="strong">{entry.address}</code>
                {entry.movedFrom && <code className="sub">From {entry.movedFrom}</code>}
              </td>
              <td>
                <strong className={entry.destructive ? "bad" : undefined}>{entry.action}</strong>
              </td>
              <td>
                <code>{entry.attributes.join(", ") || "—"}</code>
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

export function PlanReview({ plan }: { plan: Resource }) {
  const { status } = plan.attributes;
  // Plan files and logs share a retention window. Unmount when it closes.
  if (status !== "finished" || !plan.attributes["log-read-url"])
    return (
      <p className="line">{status === "pending" || status === "running" ? pending : unavailable}</p>
    );
  return <ReviewButton key={plan.id} id={plan.id} />;
}

function ReviewButton({ id }: { id: string }) {
  const [open, show] = useState(false);
  useEffect(() => {
    // A document restored from browser history may retain React state.
    const close = () => show(false);
    window.addEventListener("pagehide", close);
    return () => window.removeEventListener("pagehide", close);
  }, []);
  return (
    <>
      <div className="line spread">
        <button aria-expanded={open} onClick={() => show(!open)}>
          {open ? <ChevronDown /> : <ChevronRight />}
          {open ? "Hide proposed changes" : "Review proposed changes"}
        </button>
        <p>
          Values hidden
          {open &&
            " · […] replaces quoted keys. Each instance has its own row. ? means known after apply."}
        </p>
      </div>
      {open && <Changes id={id} />}
    </>
  );
}

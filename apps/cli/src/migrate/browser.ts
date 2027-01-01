import type { View } from "./assistant.ts";
import type { Inventory, Selection } from "./model.ts";

// Served verbatim by the CLI. Keep all runtime dependencies inside the function.
export function browser() {
  const key = "terroir.migration";
  const session = location.hash.slice(1) || sessionStorage.getItem(key) || "";
  if (location.hash) {
    sessionStorage.setItem(key, session);
    history.replaceState(null, "", "/");
  }
  const el = (id: string) => document.getElementById(id)!;
  const content = el("content");
  const error = el("error");
  const esc = (text: unknown) =>
    String(text)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  const tag = (label: string, style = "") => `<span class="tag ${style}">${esc(label)}</span>`;
  const button = (action: string, label: string, primary = false, disabled = false) =>
    `<button type="button" data-action="${action}" class="${primary ? "primary" : ""}" ${disabled ? "disabled" : ""}>${esc(label)}</button>`;
  const size = (n: number) =>
    n < 1024
      ? n + " B"
      : n < 1048576
        ? (n / 1024).toFixed(1) + " KiB"
        : (n / 1048576).toFixed(1) + " MiB";
  const title = (heading: string, caption: string) => `<h1>${heading}</h1><p>${caption}</p>`;
  const list = (rows: string[]) => `<ul>${rows.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`;
  let view: View;
  let choose = false;
  let stopped = false;
  let search = "";
  let pending = "";
  let timer: number | undefined;
  let selection: Selection = { projects: [], teams: [], workspaces: [] };
  function defaults(all: Inventory) {
    return {
      projects: all.projects.map((p) => p.id),
      teams: all.teams.map((t) => t.id),
      workspaces: all.workspaces.filter((w) => !w.blockers.length).map((w) => w.id),
    };
  }
  const toggle = (ids: string[], id: string, add: boolean) => {
    if (add && !ids.includes(id)) ids.push(id);
    if (!add && ids.includes(id)) ids.splice(ids.indexOf(id), 1);
  };
  function checkbox(group: keyof Selection, id: string, name: string, disabled = false) {
    return `<label class="check"><input type="checkbox" data-group="${group}" value="${esc(id)}" ${selection[group].includes(id) ? "checked" : ""} ${disabled ? "disabled" : ""}>${esc(name)}</label>`;
  }
  function picker(all: Inventory) {
    const eligible = all.workspaces.filter((w) => !w.blockers.length);
    const count = selection.workspaces.length;
    const blocked = all.workspaces.length - eligible.length;
    const rows = all.workspaces.map((w, i) => {
      const project = all.projects.find((p) => p.id === w.projectId);
      const bad = !!w.blockers.length;
      const notes = (bad ? w.blockers : w.warnings)
        .map((s) => `<span class="note">${esc(s)}</span>`)
        .join("");
      return `<tr data-index="${i}" class="${bad ? "blocked" : ""}"><td>${checkbox("workspaces", w.id, w.name, bad)}</td><td>${esc(project?.name ?? "Unknown")}</td><td class="mono">${esc(w.version || "Unset")}</td>
        <td>${w.serial !== undefined ? "Serial " + w.serial : w.stateId || bad ? "Unverified" : "Empty"}</td>
        <td>${bad ? tag("Blocked", "bad") : w.warnings.length ? tag("Review", "warn") : tag("Ready", "ok")}${notes}</td></tr>`;
    });
    const groups = (
      group: "teams" | "projects",
      heading: string,
    ) => `<details class="card" id="${group}"><summary>${heading}<span class="push summary">${selection[group].length} of ${all[group].length} selected</span></summary>
      <div class="pad options">${all[group].map((v) => checkbox(group, v.id, v.name)).join("") || "None found"}</div></details>`;
    return (
      title(
        "Choose what to migrate",
        "Select the resources Terraform will manage. Review the generated file before saving.",
      ) +
      `<div class="card"><div class="bar"><h2>Workspaces</h2><span class="summary">${count} of ${all.workspaces.length} selected</span><input class="push" id="filter" type="search" placeholder="Find a workspace or project" aria-label="Filter workspaces" value="${esc(search)}">${button("scan", "Rescan")}</div>
      <div class="scroll"><table><thead><tr><th><label class="check"><input id="all" type="checkbox" aria-label="Select all eligible workspaces" ${count === eligible.length ? "checked" : ""} ${eligible.length ? "" : "disabled"}>Workspace</label></th><th>Project</th><th>Terraform</th><th>Current state</th><th>Readiness</th></tr></thead>
      <tbody>${rows.join("")}</tbody></table></div><div id="empty" class="pad muted" hidden>No matching workspaces.</div>
      <div class="actions"><span class="muted">${blocked ? blocked + " blocked · " : ""}Current state only · ${size(view.maxBytes)} per file</span>
      <div class="push">${button("preview", "Review Terraform →", true, !count && !selection.projects.length && !selection.teams.length)}</div></div></div>
      ${groups("projects", "Projects")}${groups("teams", "Teams")}
      <p>Projects can be empty. Teams start without members or grants. The owners team stays unchanged.</p>
      ${all.warnings.length ? `<aside class="callout">${list(all.warnings)}</aside>` : ""}`
    );
  }
  function filter() {
    const data = view.all!;
    let n = 0;
    for (const tr of document.querySelectorAll<HTMLTableRowElement>("tr[data-index]")) {
      const w = data.workspaces[Number(tr.dataset.index)];
      const project = data.projects.find((p) => p.id === w.projectId);
      tr.hidden = !(w.name + " " + (project?.name ?? ""))
        .toLowerCase()
        .includes(search.toLowerCase().trim());
      if (!tr.hidden) n++;
    }
    el("empty").hidden = n !== 0;
  }
  function review(data: Inventory) {
    return (
      title(
        "Review Terraform",
        "The provider will manage the selected resources. State files move separately after the organization plan is applied.",
      ) +
      `<div class="card pad report"><div><strong>${data.projects.length}</strong>Projects</div><div><strong>${data.workspaces.length}</strong>Workspaces</div><div><strong>${data.teams.length}</strong>Teams</div></div>
      ${data.projects
        .filter((p) => p.isDefault)
        .map(
          (p) =>
            `<aside class="callout">Map <strong>${esc(p.name)}</strong> to Terroir’s existing default project.</aside>`,
        )
        .join("")}
      <div class="card"><div class="bar"><code>${view.file}</code><div class="push">${button("download", "Download .tf")}</div></div>
      <pre tabindex="0">${esc(view.hcl)}</pre>
      <div class="actions">${view.frozen ? "" : button("back", "Edit selection")}<span class="muted">${view.demo ? "Saving is simulated." : "Saving fixes the scope of this migration."}</span>
      <div class="push">${button("write", view.demo ? "Simulate save →" : "Save to directory →", true)}</div></div></div>
      <aside class="callout">Auto-apply and state sharing stay off. Restore variables, team access and automation separately. Review existing names in the destination before applying.</aside>`
    );
  }
  function approval() {
    const demo = view.demo;
    return (
      title(
        "Apply the organization plan",
        demo
          ? "Rehearse owner review and workspace creation using sample data."
          : "Queue a plan for the full organization directory. Review all changes in Terroir before approving.",
      ) +
      `<div class="card"><div class="bar"><code>${view.file}</code><span class="push">${tag(demo ? "Simulated" : "Saved", "ok")}</span></div>
      <div class="pad">
      ${
        view.submitted
          ? `<h2>${demo ? "Practice plan ready" : "Owner review"}</h2><p>${demo ? "The sample plan creates the selected resources. No cloud account is connected." : "Inspect the run queue before retrying. If the plan failed or was never received, reconcile it and run terroir apply from your terminal."}</p>
      ${view.runUrl ? `<a class="button primary" target="_blank" rel="noopener noreferrer" href="${esc(view.runUrl)}">Review plan in Terroir ↗</a>` : ""}`
          : `<h2>Queue a plan</h2><p>${demo ? "Practice the review step before transferring any sample state." : "Use the same owner token through transfer and any retries. The assistant never approves a plan. You may also run terroir apply on this directory."}</p>${button("submit", demo ? "Simulate plan" : "Queue for owner review", true)}`
      }
      </div>
      <div class="actions"><span class="muted">Verify workspace IDs from the applied Terraform outputs.</span>
      <div class="push">${button("check", demo ? "Simulate approval →" : "Check applied IDs →", view.submitted, demo && !view.submitted)}</div></div></div>`
    );
  }
  function progress(data: Inventory) {
    const done = view.finished;
    const n = view.receipts.filter((r) => r.stage === "verified").length;
    const running = view.busy === "transfer" || pending === "transfer";
    const rows = data.workspaces.map((w) => {
      const r = view.receipts.find((r) => r.id === w.id);
      const active = view.active === w.id;
      const status = active
        ? "Checking"
        : r?.stage === "verified"
          ? w.stateId
            ? "Verified"
            : "Empty verified"
          : (r?.stage?.replaceAll("-", " ") ?? "Waiting");
      return `<tr><td>${esc(w.name)}</td><td>${w.serial ?? "—"}</td><td>${r?.bytes ? size(r.bytes) : "—"}</td><td><code title="${r?.sha256 ?? ""}">${r?.sha256 ? r.sha256.slice(0, 14) + "…" : "—"}</code></td><td>${tag(status, active ? "info" : r?.stage === "verified" ? "ok" : "")}</td></tr>`;
    });
    const notes = data.workspaces.flatMap((w) => w.warnings.map((s) => w.name + " — " + s));
    const transfer = running
      ? button("pause", view.paused ? "Pausing…" : "Pause after workspace", false, view.paused)
      : button(
          "transfer",
          view.receipts.length ? "Resume and verify →" : "Transfer current state →",
          true,
          !stopped,
        );
    return (
      title(
        done ? "Migration verified" : "Transfer current state",
        done
          ? "Terraform owns the new configuration. Review each workspace before allowing writes."
          : "Stop source and destination writers, including CI and scheduled runs. Each source stays locked. Terroir releases each destination lock after verification.",
      ) +
      `<div class="card"><div class="bar"><h2>${n} of ${data.workspaces.length} verified</h2><div class="push">${done ? button("report", "Download receipt") : tag(running ? "In progress" : view.paused ? "Paused" : "Ready", "info")}</div>
      ${!done && !running && !view.demo && data.workspaces.some((w) => !view.receipts.some((r) => r.id === w.id)) ? button("refresh", "Refresh unstarted states") : ""}
      <progress aria-label="Workspaces verified" max="${data.workspaces.length || 1}" value="${n}"></progress></div>
      ${rows.length ? `<div class="scroll"><table><thead><tr><th>Workspace</th><th>Serial</th><th>Size</th><th>SHA-256</th><th>Status</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : ""}
      ${done ? "" : `<div class="actions"><label class="check"><input id="stopped" type="checkbox" ${stopped ? "checked" : ""} ${running ? "disabled" : ""}>I’ve stopped all writers on both sides.</label><div class="push">${transfer}</div></div>`}</div>
      ${done ? `<div class="card pad"><h2>Before cutover</h2><ul><li>Commit the generated Terraform file. Restore variables, credentials, access and state sharing.</li><li>Update cloud blocks and cross-workspace references. Reinitialize without copying state again.</li><li>Review a plan for each workspace. Resolve unexpected changes before enabling automation.</li><li>Keep sources locked and retain the original state history.</li></ul></div>` : ""}
      ${notes.length ? `<aside class="callout"><strong>Review before running Terraform</strong>${list(notes)}</aside>` : ""}`
    );
  }

  function draw() {
    const { demo, origin, destination, all, preview, written, connected, finished } = view;
    el("mode").innerHTML = demo ? tag("Offline demo", "info") : tag("Local session", "ok");
    el("route").innerHTML = esc(origin) + '<span class="arrow">→</span>' + esc(destination);
    const index = finished ? 4 : connected ? 3 : written ? 2 : preview && !choose ? 1 : 0;
    document.querySelector("ol")!.innerHTML = [
      "Select",
      "Terraform",
      "Approval",
      "Transfer",
      "Verify",
    ]
      .map(
        (name, i) =>
          `<li ${index === i ? 'aria-current="step"' : ""} class="${i < index ? "done" : ""}"><b>${i < index ? "✓" : i + 1}</b>${name}</li>`,
      )
      .join("");
    error.textContent = view.error;
    const opened = [...document.querySelectorAll("details[open]")].map((d) => d.id);
    content.innerHTML = !all
      ? title(
          "Inspect the source organization",
          "Scan projects, workspaces, teams and current state metadata. This step only reads the source.",
        ) + button("scan", "Scan organization →", true)
      : index === 0
        ? picker(all)
        : index === 1
          ? review(preview!)
          : index === 2
            ? approval()
            : progress(preview!);
    if (el("filter")) {
      filter();
      for (const id of opened) (el(id) as HTMLDetailsElement).open = true;
      (el("all") as HTMLInputElement).indeterminate =
        selection.workspaces.length > 0 &&
        selection.workspaces.length < defaults(all!).workspaces.length;
    }
    if (pending || view.busy) {
      content.querySelectorAll<HTMLInputElement>("button,input").forEach((b) => {
        if (b.dataset.action !== "pause") b.disabled = true;
        if (b.dataset.action === (pending || view.busy))
          b.textContent = b.dataset.action === "scan" ? "Scanning…" : "Working…";
      });
    }
  }
  async function request(action: string, body: unknown = {}): Promise<View> {
    const response = await fetch("/api/" + action, {
      method: "POST",
      headers: { "content-type": "application/json", "x-terroir-session": session },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as View;
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  function refresh() {
    clearTimeout(timer);
    if (view.busy || pending === "transfer")
      timer = window.setTimeout(async () => {
        try {
          const latest = await request("status");
          if (!view.busy && !pending) return;
          view = latest;
          draw();
          refresh();
        } catch {
          error.textContent = "Connection lost. Reopen the assistant to check progress.";
        }
      }, 400);
  }
  function download(report: boolean) {
    const { origin, destination, digest, receipts } = view;
    const data = report
      ? JSON.stringify({ origin, destination, digest, receipts }, null, 2)
      : view.hcl!;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([data], { type: "text/plain" }));
    link.download = report ? "migration-receipt.json" : view.file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  async function run(action: string) {
    if (action === "back") {
      choose = true;
      draw();
      return;
    }
    if (action === "download" || action === "report") {
      download(action === "report");
      return;
    }
    if (pending && action !== "pause") return;
    if (action !== "pause") pending = action;
    try {
      if (view) {
        draw();
        refresh();
      }
      view = await request(
        action,
        action === "preview" ? selection : { digest: view?.digest, review: view?.review, stopped },
      );
      if (action === "refresh") stopped = false;
      if (action === "scan" || action === "status") {
        if (view.all) selection = defaults(view.preview ?? view.all);
        search = "";
      }
      if (action === "status" && view.demo && !view.all && !view.busy) {
        pending = "";
        await run("scan");
        return;
      }
      if (action === "preview" || action === "scan") choose = false;
      if (action !== "pause") window.scrollTo(0, 0);
    } catch (e) {
      try {
        view = await request("status");
      } catch {
        error.textContent =
          "Session unavailable. Reopen the link from your terminal or restart the assistant.";
        return;
      }
      view.error = e instanceof Error ? e.message : "Check the migration and retry.";
    } finally {
      if (action !== "pause") pending = "";
      if (view) {
        draw();
        refresh();
      }
    }
  }
  content.addEventListener("click", (event) => {
    const action = (event.target as Element).closest("button")?.dataset.action;
    if (action) void run(action);
  });
  content.addEventListener("input", (e) => {
    const input = e.target as HTMLInputElement;
    if (input.id === "filter") {
      search = input.value;
      filter();
    }
  });
  content.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    const group = input.dataset.group as keyof Selection;
    const all = view.all!;
    if (input.id === "stopped") stopped = input.checked;
    else if (input.id === "all") {
      selection.workspaces = input.checked ? defaults(all).workspaces : [];
      if (input.checked)
        for (const w of all.workspaces)
          if (!w.blockers.length) toggle(selection.projects, w.projectId, true);
    } else if (group) {
      toggle(selection[group], input.value, input.checked);
      if (group === "workspaces" && input.checked)
        toggle(
          selection.projects,
          all.workspaces.find((w) => w.id === input.value)!.projectId,
          true,
        );
      if (group === "projects")
        for (const w of all.workspaces)
          if (w.projectId === input.value && !w.blockers.length)
            toggle(selection.workspaces, w.id, input.checked);
    } else return;
    draw();
    const same = [...content.querySelectorAll<HTMLInputElement>("input")].find(
      (i) => i.id === input.id && i.value === input.value && i.dataset.group === group,
    );
    same?.focus({ preventScroll: true });
  });
  void run("status");
}

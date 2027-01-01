import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "../../../../tools/bootstrap/refresh.ts";
import { generate } from "./generate.ts";
import { MigrationError, type Api, type Inventory, type Selection } from "./model.ts";
import { transfer } from "./transfer.ts";
import type { Journal, RecordBook } from "./checkpoint.ts";

export interface Setup {
  demo: boolean;
  scope: string;
  source: Api;
  destination: string;
  maxBytes: number;
  scan: () => Promise<Inventory>;
  submit: (beforeQueue: () => void) => Promise<string | undefined>;
  connect: () => Promise<{ api: Api; output: (name: string) => Promise<unknown> }>;
  journal?: Journal;
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new MigrationError(message);
}
function pick(all: Inventory, input: unknown): Inventory {
  const selection = input as Selection;
  function selected<T extends { id: string }>(rows: T[], ids: string[]) {
    check(Array.isArray(ids), "Select the resources to import.");
    const keys = new Set(ids);
    const subset = rows.filter((row) => keys.has(row.id));
    check(
      subset.length === ids.length && keys.size === ids.length,
      "Invalid selection. Review the inventory.",
    );
    return subset;
  }
  const projects = selected(all.projects, selection?.projects);
  const teams = selected(all.teams, selection?.teams);
  const workspaces = selected(all.workspaces, selection?.workspaces);
  check(projects.length + teams.length + workspaces.length, "Select at least one resource.");
  check(
    !workspaces.some((w) => w.blockers.length),
    "Resolve blocked workspaces before including them.",
  );
  check(
    workspaces.every((w) => projects.some((p) => p.id === w.projectId)),
    "Include each selected workspace’s project.",
  );
  return { projects, teams, workspaces, warnings: all.warnings };
}

export function assistant(setup: Setup) {
  const { demo, scope, source, destination, maxBytes, journal } = setup;
  const suffix = scope.slice(0, 12);
  const file = "migration_" + suffix + ".tf";
  const namespace = "imported_" + suffix;
  let book = journal?.load();
  let all = book?.selected;
  let preview = book?.selected;
  let busy = "";
  let paused = false;
  let active = "";
  let statusError = "";
  const reviewId = (data: Inventory) => sha256(JSON.stringify([scope, data]));
  function render() {
    const hcl = preview && generate(preview, namespace);
    const digest = hcl && sha256(hcl);
    if (book)
      check(
        digest === book.digest,
        "Use the same CLI release and reviewed Terraform file to resume.",
      );
    const receipts = Object.values(book?.receipts ?? {}).map(
      ({ id, stage, bytes, sha256, targetId, sourceStateId, targetStateId }) => ({
        id,
        targetId,
        sourceStateId,
        targetStateId,
        stage,
        bytes,
        sha256,
      }),
    );
    const finished =
      book?.targets &&
      book.selected.workspaces.every((w) => book?.receipts[w.id]?.stage === "verified");
    return {
      demo,
      origin: new URL(source.endpoint.origin).host + "/" + source.endpoint.org,
      destination,
      maxBytes,
      file,
      all,
      preview,
      hcl,
      digest,
      review: preview && reviewId(preview),
      receipts,
      active,
      busy,
      paused,
      error: statusError,
      frozen: !!book,
      written: !!book?.written,
      submitted: !!book?.submitted,
      runUrl: book?.runUrl,
      connected: !!book?.targets,
      finished: !!finished,
    };
  }
  // Persist intent before each remote mutation, including a potentially ambiguous run submission.
  function persist(next: RecordBook) {
    journal?.save(next);
    book = next;
  }

  async function connect(current: RecordBook) {
    const { api, output } = await setup.connect();
    const value = await output(namespace + "_workspace_ids");
    check(
      value && typeof value === "object" && !Array.isArray(value),
      "No matching output yet. Review and apply the organization plan, then check again.",
    );
    const targets: Record<string, string> = {};
    const seen = new Set<string>();
    for (const { id } of current.selected.workspaces) {
      const target = (value as Record<string, unknown>)[id];
      check(
        typeof target === "string" &&
          /^ws-[\w-]+$/.test(target) &&
          !seen.has(target) &&
          (!current.targets || current.targets[id] === target),
        "The applied workspace IDs are missing, duplicated or changed. Check the organization plan.",
      );
      targets[id] = target;
      seen.add(target);
    }
    if (!current.targets) persist({ ...current, targets });
    return { api, targets };
  }

  async function act(action: string, input: unknown) {
    const body = input as { digest?: string; review?: string; stopped?: boolean };
    if (action === "scan" && !book) {
      const scan = await setup.scan();
      scan.teams = scan.teams.filter((t) => t.name.toLowerCase() !== "owners");
      for (const ws of scan.workspaces) {
        if (ws.bytes && ws.bytes > maxBytes)
          ws.blockers.push("State exceeds the configured transfer limit.");
        if (ws.name.toLowerCase() === "platform-bootstrap")
          ws.blockers.push("Reserved workspace name.");
      }
      all = scan;
      preview = undefined;
      return;
    }
    if (action === "preview" && all && !book) {
      const selected = pick(all, input);
      generate(selected, namespace);
      preview = selected;
      return;
    }
    check(preview, "Scan and review the configuration first.");
    const hcl = generate(preview, namespace);
    const digest = sha256(hcl);
    check(
      body?.review === reviewId(preview) &&
        body.digest === digest &&
        (!book || book.digest === digest),
      "The reviewed configuration changed. Reload the assistant.",
    );
    if (action === "write") {
      if (!book) persist({ scope, selected: preview, digest, receipts: {} });
      journal?.write(file, hcl);
      persist({ ...book!, written: true });
      return;
    }
    check(book?.written, "Save the reviewed configuration first.");
    journal?.verify(file, digest);
    const current = book;
    if (action === "submit" && !current.submitted && !current.targets) {
      const runUrl = await setup.submit(() => persist({ ...current, submitted: true }));
      persist({ ...current, submitted: true, runUrl });
      return;
    }
    if (action === "check") {
      await connect(current);
      return;
    }
    // Source writers may have advanced while the organization plan was under
    // review. Never replace the identity of a transfer we have started.
    if (action === "refresh" && current.targets) {
      const updated = await setup.scan();
      const byId = new Map(updated.workspaces.map((w) => [w.id, w]));
      const workspaces = current.selected.workspaces.map((w) => {
        if (current.receipts[w.id]) return w;
        const latest = byId.get(w.id);
        check(
          latest &&
            !latest.blockers.length &&
            latest.projectId === w.projectId &&
            (!latest.bytes || latest.bytes <= maxBytes),
          "Resolve source changes before refreshing " + w.name + ".",
        );
        return latest;
      });
      const selected = { ...current.selected, workspaces };
      check(
        generate(selected, namespace) === hcl,
        "Workspace settings changed. Reconcile the reviewed Terraform before continuing.",
      );
      persist({ ...current, selected });
      preview = all = selected;
      return;
    }
    check(
      action === "transfer" && current.targets && body.stopped === true,
      "Verify the applied IDs and confirm writers have stopped.",
    );
    paused = false;
    const { api, targets } = await connect(current);
    for (const w of current.selected.workspaces) {
      if (paused) break;
      active = w.id;
      if (demo && current.receipts[w.id]?.stage !== "verified") await delay(550);
      await transfer(
        source,
        api,
        w,
        { id: targets[w.id], name: w.name },
        book.receipts[w.id],
        (receipt) => {
          persist({ ...book!, receipts: { ...book!.receipts, [w.id]: receipt } });
        },
        maxBytes,
      );
    }
  }
  return async (action: string, input: unknown) => {
    if (action === "status") return render();
    if (action === "pause" && busy === "transfer") {
      paused = true;
      return render();
    }
    check(!busy, "A migration operation is already running.");
    statusError = "";
    busy = action;
    try {
      await act(action, input);
    } catch (error) {
      statusError =
        (active
          ? (all?.workspaces.find((w) => w.id === active)?.name ?? "Workspace") + " — "
          : "") +
        (error instanceof MigrationError
          ? error.message
          : "Check the local directory, owner sign-in and installation. Inspect any queued plan before retrying.");
      throw new MigrationError(statusError);
    } finally {
      busy = "";
      active = "";
    }
    return render();
  };
}
export type View = Awaited<ReturnType<ReturnType<typeof assistant>>>;

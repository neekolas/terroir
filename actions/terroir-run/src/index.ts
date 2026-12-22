import { setTimeout as sleep } from "node:timers/promises";
import {
  connect,
  isLatest,
  request,
  requireLatest,
  settings,
  type Client,
  type Resource,
  type Settings,
} from "../../shared/src/client.ts";
import {
  Diagnostic,
  env,
  execute,
  flag,
  input,
  integer,
  output,
  requireThat,
} from "../../shared/src/github.ts";
import { archive } from "../../shared/src/tarball.ts";
import { incomplete, observe, type Outcome, type Watching } from "./lifecycle.ts";
import { report, type Reference } from "./report.ts";

const lines = (key: string) =>
  input(key, "")
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean);

function options() {
  const mode = input("mode", "speculative-plan");
  requireThat(["speculative-plan", "plan", "apply", "destroy"].includes(mode), "Unknown mode");
  const speculative = mode === "plan" || mode === "speculative-plan";
  const auto = flag("auto-approve");
  requireThat(!auto || !speculative, "Cannot auto-approve a plan-only run");
  requireThat(
    ["upsert", "append", "none"].includes(input("comment-mode", "upsert")),
    "Invalid comment mode",
  );
  flag("comment-pr");
  flag("check-run");
  flag("step-summary", true);
  const config = settings(speculative ? "plan" : auto || mode === "destroy" ? "apply" : "queue");
  const { sha, repo } = config.context;
  const message = [
    input("message", ""),
    `GitHub Actions by ${env("GITHUB_ACTOR")} · https://github.com/${repo}/actions/runs/${env("GITHUB_RUN_ID")}`,
    `https://github.com/${repo}/commit/${sha}`,
  ]
    .filter(Boolean)
    .join("\n");
  const variables = lines("vars").map((pair) => {
    const i = pair.indexOf("=");
    requireThat(
      i > 0 && /^[a-zA-Z_][\w-]*$/.test(pair.slice(0, i)),
      "Expected one variable KEY=VALUE per line",
    );
    return { key: pair.slice(0, i), value: pair.slice(i + 1) };
  });
  const attributes = {
    message,
    variables,
    "target-addrs": lines("targets"),
    "replace-addrs": lines("replace"),
    "is-destroy": mode === "destroy",
    "auto-apply": false,
    "plan-only": speculative,
  };
  return {
    config,
    auto,
    speculative,
    attributes,
    deadline: Date.now() + integer("timeout-seconds", 1, 21_000, 1_200) * 1000,
  };
}

async function upload(
  client: Client,
  config: Settings,
  speculative: boolean,
  deadline: number,
  signal: AbortSignal,
) {
  const workspace = await client.resource(
    `organizations/${config.organization}/workspaces/${config.workspace}`,
  );
  requireThat(
    workspace.id === client.workspaceId && workspace.attributes["execution-mode"] === "remote",
    "Select a remote workspace matching the CI grant",
  );
  const root = workspace.attributes["working-directory"] ?? "";
  requireThat(typeof root === "string", "Invalid workspace working directory");
  const bytes = archive(
    config.context.sha,
    input("working-directory", "."),
    root,
    lines("var-file"),
    deadline,
  );
  requireThat(Date.now() < deadline, "Deadline expired before upload");
  const cv = await client.resource(`workspaces/${workspace.id}/configuration-versions`, {
    data: {
      type: "configuration-versions",
      attributes: { "auto-queue-runs": false, speculative, provisional: false },
    },
  });
  const url = new URL(String(cv.attributes["upload-url"]));
  requireThat(
    url.origin === config.origin &&
      !url.username &&
      !url.password &&
      /^\/signed\/[^/]+\//.test(url.pathname) &&
      url.pathname.endsWith(`/configuration-versions/${cv.id}/upload`),
    "Unexpected upload destination",
  );
  await request(
    "Configuration upload",
    url,
    { method: "PUT", signal, headers: { "content-type": "application/octet-stream" }, body: bytes },
    120_000,
  );
  while (Date.now() < deadline) {
    const uploaded = await client.resource("configuration-versions/" + cv.id);
    if (uploaded.attributes.status === "uploaded") return cv.id;
    requireThat(
      ["pending", "uploading", "fetching"].includes(String(uploaded.attributes.status)),
      "Configuration upload rejected",
    );
    await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
  throw new Diagnostic("Deadline expired before the configuration was ready");
}

async function follow(
  client: Client,
  config: Settings,
  ref: Reference,
  watching: Watching,
  deadline: number,
  signal: AbortSignal,
) {
  const { id } = ref;
  let last: unknown;
  let outcome: Outcome = incomplete;
  let plan: Resource | undefined;
  let delay = 500;
  let pauseDelay = 500;
  try {
    while (Date.now() < deadline) {
      const { payload, retryAfter } = await client.read("runs/" + id);
      const { data: run } = payload as { data: Resource };
      const { status, actions } = run.attributes;
      requireThat(
        run.id === id && run.attributes["plan-only"] === (watching === "speculative"),
        "Unexpected run response",
      );
      const step = observe(watching, status, actions?.["is-confirmable"] === true);
      if (step.kind === "incomplete") break;
      if (last !== status) {
        console.log("Terroir " + id + " · " + status);
        last = status;
        delay = 500;
      }
      if ((step.kind === "approve" || step.kind === "success") && !plan) {
        const planId = run.relationships?.plan?.data?.id;
        requireThat(planId && /^plan-[\w-]+$/.test(planId), "Missing plan reference");
        const details = await client.resource("plans/" + planId);
        requireThat(
          details.id === planId && details.attributes.status === "finished",
          "Expected a finished plan",
        );
        plan = details;
      }
      if (step.kind === "success" || step.kind === "failure") {
        outcome = step;
        break;
      }
      watching = step.next;
      let wait = Math.max(delay, retryAfter);
      if (step.kind === "approve" && Date.now() < deadline) {
        requireThat(plan?.id === run.relationships?.plan?.data?.id, "Approval plan changed");
        const latest = await isLatest(config, { deadline, signal });
        // A plan left waiting would hold up the run of the newer commit.
        const result = latest
          ? await client.decide(
              id,
              "apply",
              "Explicitly approved by the protected GitHub Actions job",
            )
          : await client.decide(id, "discard", "main moved to a newer commit before approval");
        if (!latest && result.kind === "accepted")
          console.log("::warning::Discarded the plan because main has a newer commit.");
        if (result.kind === "paused") {
          // No decision reached the run. Re-read before deciding again.
          if (pauseDelay === 500)
            console.log("Maintenance paused the decision. Waiting to recheck the run.");
          watching = "automatic";
          wait = Math.max(wait, pauseDelay, result.retryAfter);
          pauseDelay = Math.min(pauseDelay * 2, 30_000);
        }
      }
      if (wait >= deadline - Date.now()) break;
      await sleep(wait);
      delay = Math.min(delay * 2, 2000);
    }
  } finally {
    // A lost response to confirmation is ambiguous. Always publish the link,
    // even if polling or credential refresh failed. Never resubmit the write.
    await report(client, config, ref, outcome, plan);
  }
  requireThat(
    outcome.kind === "success",
    "Terroir run " + outcome.status + ". Inspect the run link.",
  );
}

async function enqueue({ config, speculative, attributes, deadline }: ReturnType<typeof options>) {
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const client = await connect(config, { deadline, signal });
  const cv = await upload(client, config, speculative, deadline, signal);
  await requireLatest(config, { deadline, signal });
  requireThat(Date.now() < deadline, "Deadline expired before enqueue");
  const url = `${config.origin}/workspaces/${client.workspaceId}/runs`;
  try {
    const run = await client.resource("runs", {
      data: {
        type: "runs",
        attributes,
        relationships: {
          workspace: { data: { type: "workspaces", id: client.workspaceId } },
          "configuration-version": { data: { type: "configuration-versions", id: cv } },
        },
      },
    });
    requireThat(/^run-[\w-]+$/.test(run.id), "Invalid run ID");
    return { client, signal, ref: { id: run.id, url: url + "/" + run.id } };
  } catch (error) {
    console.log("::warning::Could not verify run creation. Inspect " + url + " before retrying.");
    throw error;
  }
}

execute(async () => {
  const job = options();
  const { config, auto, speculative, deadline } = job;
  const { client, signal, ref } = await enqueue(job).catch((error: unknown) => {
    output("status", "incomplete");
    throw error;
  });
  console.log("Terroir run " + ref.url);
  output("run-id", ref.id);
  output("run-url", ref.url);
  // Only a speculative run can be cleaned up on job cancellation.
  if (speculative) {
    for (const [key, value] of Object.entries({
      hostname: config.hostname,
      organization: config.organization,
      workspace: config.workspace,
      run_id: ref.id,
      subject_id: client.subjectId,
    })) {
      output(key, value, "GITHUB_STATE");
    }
  }
  await follow(
    client,
    config,
    ref,
    speculative ? "speculative" : auto ? "automatic" : "manual",
    deadline,
    signal,
  );
});

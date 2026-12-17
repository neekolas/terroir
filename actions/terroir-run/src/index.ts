import { setTimeout as sleep } from "node:timers/promises";
import {
  connect,
  request,
  settings,
  type Client,
  type Resource,
  type Settings,
} from "../../shared/src/client.ts";
import {
  env,
  execute,
  flag,
  input,
  integer,
  output,
  requireThat,
} from "../../shared/src/github.ts";
import { archive } from "../../shared/src/tarball.ts";
import { outputs, report } from "./report.ts";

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

async function upload(client: Client, config: Settings, speculative: boolean, deadline: number) {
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
  );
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
    { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes },
    120_000,
  );
  while (Date.now() < deadline) {
    const uploaded = await client.resource("configuration-versions/" + cv.id);
    if (uploaded.attributes.status === "uploaded") return cv.id;
    requireThat(
      ["pending", "uploading", "fetching"].includes(String(uploaded.attributes.status)),
      "Configuration upload rejected",
    );
    await sleep(1000);
  }
  throw new Error("Upload deadline");
}

async function follow(
  client: Client,
  id: string,
  auto: boolean,
  speculative: boolean,
  deadline: number,
) {
  let last: unknown;
  let confirmed = false;
  let plan: Resource | undefined;
  let delay = 500;
  while (Date.now() < deadline) {
    const response = await client.api("runs/" + id);
    const { data: run } = (await response.json()) as { data: Resource };
    const status = run.attributes.status;
    const ready = status === "planned" || status === "planned_and_saved";
    const finished = status === "planned_and_finished" || status === "applied";
    const failed =
      status === "canceled" ||
      status === "force_canceled" ||
      status === "errored" ||
      status === "discarded";
    requireThat(
      run.id === id &&
        typeof status === "string" &&
        (ready ||
          finished ||
          failed ||
          ["pending", "plan_queued", "planning", "confirmed", "apply_queued", "applying"].includes(
            status,
          )),
      "Unexpected run response",
    );
    if (last !== status) {
      console.log("Terroir " + id + " · " + status);
      last = status;
      delay = 500;
    }
    if (failed) return { status, plan };
    if ((ready || finished) && !plan) {
      const planId = run.relationships?.plan?.data?.id;
      requireThat(planId && /^plan-[\w-]+$/.test(planId), "Missing plan reference");
      plan = await client.resource("plans/" + planId);
    }
    if (finished) return { status, plan };
    if (ready) {
      requireThat(!speculative, "Unexpected approval gate for a speculative plan");
      if (!auto) return { status, plan };
      if (!confirmed && Date.now() < deadline) {
        // No retries on uncertain writes. A fresh read may still see 'planned'.
        confirmed = true;
        await client.api("runs/" + id + "/actions/apply", {
          comment: "Explicitly approved by the protected GitHub Actions job",
        });
      }
    }
    const retry = Number(response.headers.get("retry-after")) * 1000;
    await sleep(Math.min(Math.max(retry || 0, delay), Math.max(0, deadline - Date.now())));
    delay = Math.min(delay * 2, 2000);
  }
  return { status: "incomplete", plan };
}

execute(async () => {
  const { config, auto, speculative, attributes, deadline } = options();
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const client = await connect(config, signal);
  const cv = await upload(client, config, speculative, deadline);
  requireThat(Date.now() < deadline, "Deadline expired before enqueue");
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
  const ref = {
    id: run.id,
    url: `${config.origin}/workspaces/${client.workspaceId}/runs/${run.id}`,
  };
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
    })) {
      output(key, value, "GITHUB_STATE");
    }
  }
  const result = await follow(client, ref.id, auto, speculative, deadline).catch(
    (error: unknown) => {
      if (signal.aborted) return { status: "incomplete", plan: undefined };
      output("status", "incomplete");
      throw error;
    },
  );
  try {
    if (result.status === "applied" && config.permission === "apply") await outputs(client);
  } finally {
    await report(config, ref, result.status, result.plan);
  }
});

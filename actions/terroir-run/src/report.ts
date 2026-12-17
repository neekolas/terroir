import { appendFileSync } from "node:fs";
import { request, type Client, type Resource, type Settings } from "../../shared/src/client.ts";
import { env, flag, input, output, requireThat } from "../../shared/src/github.ts";

export type Reference = { id: string; url: string };
const counts = {
  "add-count": "resource-additions",
  "change-count": "resource-changes",
  "replace-count": "resource-replacements",
  "destroy-count": "resource-destructions",
};

async function publish(
  config: Settings,
  ref: Reference,
  status: string,
  markdown: string,
  success: boolean,
) {
  const { repo, pr, head } = config.context;
  const mode = input("comment-mode", "upsert");
  const comment = pr && flag("comment-pr") && mode !== "none";
  const check = flag("check-run");
  if (!comment && !check) return;
  const base = new URL(env("GITHUB_API_URL"));
  requireThat(base.protocol === "https:", "GitHub API requires HTTPS");
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await request(
      "GitHub API",
      base.href.replace(/\/$/, "") + "/repos/" + repo + "/" + path,
      {
        method,
        headers: {
          authorization: "Bearer " + input("github-token"),
          "content-type": "application/json",
          accept: "application/vnd.github+json",
        },
        body: JSON.stringify(body),
      },
      10_000,
    );
    return response.json();
  };
  if (comment) {
    try {
      const path = "issues/" + pr + "/comments";
      const marker = `<!-- terroir-plan:workspace=${config.organization}/${config.workspace} -->`;
      const body = { body: marker + "\n" + markdown };
      let id: number | undefined;
      if (mode === "upsert") {
        for (let page = 1; !id; page++) {
          requireThat(page <= 20, "Too many comments to update safely");
          const list = (await api(path + "?per_page=100&page=" + page)) as {
            id: number;
            body: string;
            user: { login: string };
          }[];
          id = list.find(
            (c) => c.user.login === "github-actions[bot]" && c.body.startsWith(marker + "\n"),
          )?.id;
          if (list.length < 100) break;
        }
      }
      if (id && Number.isSafeInteger(id)) await api("issues/comments/" + id, "PATCH", body);
      else await api(path, "POST", body);
    } catch {
      console.log("::warning::Could not publish PR summary. Check pull-requests write access.");
    }
  }
  if (check) {
    try {
      await api("check-runs", "POST", {
        name: `terroir / ${config.organization}/${config.workspace}`,
        head_sha: head,
        details_url: ref.url,
        status: "completed",
        conclusion: status === "incomplete" ? "action_required" : success ? "success" : "failure",
        output: { title: "Terroir " + status, summary: markdown },
      });
    } catch {
      console.log("::warning::Could not publish check. Check checks write access.");
    }
  }
}

export async function report(config: Settings, ref: Reference, status: string, plan?: Resource) {
  output("status", status);
  const success = ["applied", "planned_and_finished", "planned", "planned_and_saved"].includes(
    status,
  );
  // Never render server text, addresses, Terraform logs or raw plan JSON here.
  const { repo, sha } = config.context;
  const lines = [
    `### Terroir · \`${config.organization}/${config.workspace}\``,
    "",
    `[Run \`${ref.id}\`](${ref.url}) · **${status}** · [\`${sha.slice(0, 12)}\`](https://github.com/${repo}/commit/${sha})`,
  ];
  if (plan) {
    const cells: string[] = [];
    for (const [field, key] of Object.entries(counts)) {
      const count = plan.attributes[key];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
        output(field, String(count));
        cells.push(String(count));
      } else cells.push("—");
    }
    const changes = plan.attributes["has-changes"];
    if (typeof changes === "boolean") output("has-changes", String(changes));
    lines.push(
      "",
      "| Add | Change | Replace | Destroy |",
      "| ---: | ---: | ---: | ---: |",
      "| " + cells.join(" | ") + " |",
    );
  }
  if (status === "incomplete")
    lines.push(
      "",
      "Job ended before completion. Inspect the pending run before taking any further action.",
    );
  if (status === "planned" || status === "planned_and_saved")
    lines.push("", "Waiting for review and confirmation in Terroir.");
  const markdown = lines.join("\n") + "\n";
  output("plan-summary-markdown", markdown);
  if (flag("step-summary", true)) appendFileSync(env("GITHUB_STEP_SUMMARY"), markdown);
  await publish(config, ref, status, markdown, success);
  requireThat(success, "Terroir run " + status + ". Inspect the run link.");
}

export async function outputs(client: Client) {
  const values: Record<string, unknown> = Object.create(null);
  for (let page = 1; ; page++) {
    const result = await client.api(
      `workspaces/${client.workspaceId}/current-state-version-outputs?page[number]=${page}&page[size]=100`,
    );
    const { data, meta } = (await result.json()) as {
      data: Resource[];
      meta?: { pagination?: { "next-page"?: number } };
    };
    for (const { attributes } of data) {
      requireThat(typeof attributes.name === "string", "Invalid output name");
      values[attributes.name] = attributes.sensitive === false ? attributes.value : null;
    }
    if (!meta?.pagination?.["next-page"]) break;
    requireThat(page < 100, "Too many output pages");
  }
  const json = JSON.stringify(values);
  requireThat(json.length < 400_000, "Outputs exceed the step output limit");
  output("outputs-json", json);
}

import { connect, settings } from "../../shared/src/client.ts";
import { execute, requireThat } from "../../shared/src/github.ts";

execute(async () => {
  const id = process.env.STATE_run_id;
  if (!id) return;
  requireThat(/^run-[\w-]+$/.test(id), "Invalid cleanup reference");
  const client = await connect(settings("plan", true));
  requireThat(client.subjectId === process.env.STATE_subject_id, "The GitHub grant changed");
  const run = await client.resource("runs/" + id);
  if (
    run.id === id &&
    run.attributes["plan-only"] === true &&
    run.attributes.actions?.["is-cancelable"] === true &&
    ["pending", "plan_queued", "planning"].includes(String(run.attributes.status))
  ) {
    await client.api("runs/" + id + "/actions/cancel", { comment: "GitHub Actions job canceled" });
  }
}, true);

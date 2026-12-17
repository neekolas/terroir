import { connect, settings } from "../../shared/src/client.ts";
import { execute, requireThat } from "../../shared/src/github.ts";

execute(async () => {
  const id = process.env.STATE_run_id;
  if (!id) return;
  requireThat(/^run-[\w-]+$/.test(id), "Invalid cleanup reference");
  const client = await connect(settings("plan", true));
  const run = await client.resource("runs/" + id);
  if (
    run.id === id &&
    run.attributes["plan-only"] === true &&
    ["pending", "plan_queued", "planning"].includes(String(run.attributes.status))
  ) {
    await client.api("runs/" + id + "/actions/cancel", { comment: "GitHub Actions job canceled" });
  }
}, true);

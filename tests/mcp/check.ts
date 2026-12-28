// Owner: agents. Run with pnpm integration node tests/mcp/check.ts
// The official client uses the MCP server against real Terraform runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { text as body } from "node:stream/consumers";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";

const {
  APP_ORIGIN: origin,
  TERROIR_TOKEN: token,
  TERROIR_ACCESS_JWT: consoleJwt,
  TERROIR_AGENT_JWT: agentJwt,
  TERROIR_ORG: org,
  TERROIR_TMP: tmp,
  TERROIR_MOCK_PORT: receiverPort,
} = process.env as Record<string, string>;
assert.equal(new URL(origin).hostname, "127.0.0.1");

// Answers of the server under test. The assertions below are their schema.
// oxlint-disable-next-line typescript/no-explicit-any
type Json = Record<string, any>;
async function request(path: string, init: RequestInit, status = 200): Promise<Json> {
  const response = await fetch(origin + path, init);
  const text = await response.text();
  assert.equal(response.status, status, path + " " + text.slice(0, 300));
  return text ? JSON.parse(text) : {};
}
const api = (path: string, body?: unknown) =>
  request(
    "/api/v2/" + path,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify(body),
    },
    body ? 201 : 200,
  );
const dashboard = (path: string, method = "GET", body?: unknown, status = body ? 204 : 200) =>
  request(
    "/api/internal/" + path,
    {
      method,
      headers: {
        Origin: origin,
        "Cf-Access-Jwt-Assertion": consoleJwt,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
    status,
  );

const organization = "organizations/" + org;
async function project(name: string): Promise<string> {
  const data = { type: "projects", attributes: { name } };
  return (await api(organization + "/projects", { data })).data.id;
}
async function workspace(name: string, projectId: string): Promise<string> {
  const data = {
    type: "workspaces",
    attributes: { name, "execution-mode": "remote", "auto-apply": true },
    relationships: { project: { data: { type: "projects", id: projectId } } },
  };
  return (await api(organization + "/workspaces", { data })).data.id;
}
async function configure(id: string, terraform: string) {
  const folder = mkdtempSync(join(tmp, "configuration-"));
  const archive = folder + ".tar.gz";
  writeFileSync(join(folder, "main.tf"), terraform);
  execFileSync("tar", ["-czf", archive, "-C", folder, "."]);
  const { data } = await api(`workspaces/${id}/configuration-versions`, {
    data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } },
  });
  const url = new URL(data.attributes["upload-url"]);
  assert.equal(url.origin, origin);
  await request(url.pathname, { method: "PUT", body: readFileSync(archive) });
}

const answers: string[] = [];
const nonLogAnswers: string[] = [];
async function connect(
  jwt = agentJwt,
  version = "2026-07-28",
  followRuns = true,
  webhook?: { url: string },
) {
  const tasks = new TasksClientExtension();
  const events = new EventsClientExtension({ webhook });
  const client = new Client(
    { name: "check", title: "Check\u202e agent", version: "1.0" },
    {
      versionNegotiation: { mode: { pin: version } },
      ...(followRuns && { extensions: [tasks, events] }),
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: { "Cf-Access-Jwt-Assertion": jwt } },
    }),
  );
  function read(answer: Json, log = false) {
    answers.push(JSON.stringify(answer));
    if (!log) nonLogAnswers.push(JSON.stringify(answer));
    const [first, second] = answer.content.map((part: Json) => part.text);
    const value: Json = first.startsWith("{") ? JSON.parse(first) : { error: first };
    return { value, text: second as string | undefined, failed: !!answer.isError };
  }
  async function call(name: string, args: Json = {}) {
    return read((await client.callTool({ name, arguments: args })) as Json, name === "get_run_log");
  }
  async function refused(name: string, args: Json, error: RegExp) {
    const { value, failed } = await call(name, args);
    assert(failed, name + " " + JSON.stringify(value));
    assert.match(value.error, error);
  }
  async function start(name: string, args: Json): Promise<string> {
    const outcome = (await tasks.callTool({ name, arguments: args })) as Json;
    assert.equal(outcome.kind, "task", JSON.stringify(outcome));
    assert.equal(outcome.task.status, "working");
    return outcome.task.taskId;
  }
  async function follow(taskId: string) {
    for (;;) {
      const task = (await tasks.get(taskId)) as Json;
      if (task.status === "completed") return read(task.result);
      assert.equal(task.status, "working");
      await sleep(300);
    }
  }
  async function listen(
    name: string,
    filter: Json = {},
    delivery: "push" | "poll" | "webhook" = "push",
    cursor: string | null = null,
  ) {
    const subscription = await events.subscribe({ name, arguments: filter, delivery, cursor });
    const heard: Json[] = [];
    const ended = (async () => {
      for await (const event of subscription)
        heard.push({ ...event, delay: Date.now() - Date.parse(event.timestamp) });
    })().then(
      () => new Error("canceled"),
      (e: Error) => e,
    );
    return { subscription, heard, ended };
  }
  const names = async () => (await client.listTools()).tools.map((tool) => tool.name);
  return { client, tasks, events, call, refused, start, follow, listen, names };
}
async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await sleep(200);
  }
  assert.fail("Timed out: " + what);
}
const rejected = (promise: Promise<unknown>, reason: RegExp) =>
  assert.rejects(promise, (e: Error & { data?: { text?: string } }) => {
    assert.match(e.message + " " + e.data?.text, reason);
    return true;
  });

const staging = await project("staging");
const production = await project("production");
const web = await workspace("web", staging);
const jobs = await workspace("jobs", staging);
const db = await workspace("db", production);
const variable = (key: string, value: string, sensitive: boolean) =>
  api(`workspaces/${web}/vars`, {
    data: { type: "vars", attributes: { key, value, sensitive, category: "terraform" } },
  });
await variable("plain", "plain-value", false);
await variable("secret", "secret-value", true);
const webConfiguration = (value: string) => `
variable "plain" { type = string }
variable "secret" {
  type      = string
  sensitive = true
}
resource "terraform_data" "x" { input = "${value}" }
resource "terraform_data" "each" {
  for_each = toset(["instance-key"])
  input    = var.secret
}
output "x" { value = terraform_data.x.output }
`;
await configure(web, webConfiguration("planned-value"));
await configure(jobs, 'resource "terraform_data" "x" { input = file("missing.txt") }\n');
await configure(db, 'resource "terraform_data" "x" {}\n');

// A sign-in works only at the address it is for.
const signedIn = (jwt: string) => ({ headers: { "Cf-Access-Jwt-Assertion": jwt } });
await rejected(connect(consoleJwt), /401/);
await request("/api/internal/session", signedIn(agentJwt), 401);
await request("/api/v2/account/details", signedIn(agentJwt), 401);
await request("/mcp", { headers: { Authorization: "Bearer " + token } }, 401);
await request("/mcp", { headers: { ...signedIn(agentJwt).headers, Origin: origin } }, 403);

const turn = (whose: "agents" | "agents/mine", enabled: boolean) =>
  dashboard(whose, "PUT", { enabled });
const allow = (target: string, level: string) =>
  dashboard("agents/rules/" + target, "PUT", { level });
await rejected(connect(), /turned off.*\/agents/);
await turn("agents", true);
await rejected(connect(agentJwt, "2025-11-25"), /version/i);

const agent = await connect();
const reading = [
  "list_workspaces",
  "get_workspace",
  "list_runs",
  "get_run",
  "get_run_changes",
  "get_run_log",
];
assert.deepEqual(await agent.names(), reading);
const nothing = await agent.call("list_workspaces");
assert.deepEqual(nothing.value.workspaces, []);
assert.match(nothing.value.note, /\/agents/);

await allow(staging, "view");
await agent.refused("get_workspace", { workspace: "db" }, /not found/);
assert.deepEqual(await agent.names(), reading);
await allow(staging, "start");
assert.deepEqual(await agent.names(), [...reading, "start_run", "cancel_run"]);
await allow(web, "approve");
assert.deepEqual(await agent.names(), [...reading, "start_run", "cancel_run", "approve_run"]);

// What agents may not see looks as if it did not exist.
const listed = (await agent.call("list_workspaces", { project: "Staging" })).value;
assert.deepEqual(
  listed.workspaces.map((w: Json) => [w.workspace, w.project, w.agents_may]),
  [
    ["jobs", "staging", ["view", "start"]],
    ["web", "staging", ["view", "start", "approve"]],
  ],
);
await agent.refused("list_workspaces", { project: "production" }, /not found/);
for (const workspace of ["db", "missing"]) {
  await agent.refused("get_workspace", { workspace }, /^Workspace not found/);
  await agent.refused("list_runs", { workspace }, /^Workspace not found/);
  await agent.refused(
    "start_run",
    { workspace, type: "plan_only", message: "x" },
    /^Workspace not found/,
  );
}
const settings = (await agent.call("get_workspace", { workspace: "web" })).value;
assert.deepEqual(settings.variables, [
  { name: "plain", category: "terraform", sensitive: false, source: "workspace" },
  { name: "secret", category: "terraform", sensitive: true, source: "workspace" },
]);

// Events reach every agent that may see the run, whoever started it.
const { events: offered } = await agent.events.list();
assert.deepEqual(
  offered.map(({ name, delivery }) => [name, ...delivery]),
  [
    "run.created",
    "run.needs_approval",
    "run.failed",
    "run.completed",
    "workspace.drift_detected",
  ].map((name) => [name, "poll", "push"]),
);
const created = await agent.listen("run.created");
const applicable = await agent.listen("run.created", { skip_plan_only: true });
const waiting = await agent.listen("run.needs_approval", { workspace: "web" });
const failed = await agent.listen("run.failed", {}, "poll");
const completed = await agent.listen("run.completed", { skip_plan_only: true });
const drifted = await agent.listen("workspace.drift_detected");
for (const hidden of ["db", "missing"])
  await rejected(agent.listen("run.failed", { workspace: hidden }), /^Workspace not found/);
await rejected(agent.listen("run.failed", { project: "staging" }), /Unrecognized key/);
const apiRun = async (id: string, attributes: Json = {}): Promise<string> =>
  (
    await api("runs", {
      data: {
        type: "runs",
        attributes,
        relationships: { workspace: { data: { type: "workspaces", id } } },
      },
    })
  ).data.id;
const unseen = await apiRun(db);

// The workspace applies on its own, but never what an agent started.
const webRun = { workspace: "web", type: "plan_and_apply", message: "First run" };
const planTask = await agent.start("start_run", webRun);
const [first] = planTask.split(".");
const planned = await agent.follow(planTask);
assert(!planned.failed);
assert.equal(planned.value.status, "planned");
assert.deepEqual(planned.value.planned, { add: 2, change: 0, destroy: 0 });
assert.equal(planned.value.approval.agents_may_approve, true);
assert.equal(planned.value.started_by.agent, "Check agent 1.0");
const changes = (await agent.call("get_run_changes", { run: first })).value;
assert.deepEqual(changes.totals, { Create: 3 });
assert.deepEqual(
  changes.changes.map((c: Json) => c.resource),
  ["terraform_data.each[…]", "terraform_data.x", "output.x"],
);

await agent.refused("approve_run", { run: first }, /comment/);
await allow(web, "start");
await rejected(agent.call("approve_run", { run: first, comment: "Fine" }), /not found/);
await allow(staging, "approve");
await allow(web, "start");
const approver = await connect();
await approver.refused("approve_run", { run: first, comment: "Fine" }, /does not let agents/);
await approver.refused("cancel_run", { run: first }, /does not let agents/);
await allow(web, "approve");
const applied = await agent.follow(
  await agent.start("approve_run", { run: first, comment: "Read the plan" }),
);
assert.equal(applied.value.status, "applied");
assert.equal(applied.value.decisions[0].by.agent, "Check agent 1.0");
assert.equal(applied.value.decisions[0].comment, "Read the plan");
await agent.refused("approve_run", { run: first, comment: "Again" }, /does not wait/);
await agent.refused("cancel_run", { run: first }, /has ended/);

const planLog = await agent.call("get_run_log", { run: first, phase: "plan" });
assert(planLog.text!.includes("terraform_data.each[…] will be created"));
assert(planLog.text!.includes("planned-value"));
const log = await agent.call("get_run_log", { run: first, phase: "apply" });
assert.equal(log.value.log_finished, true);
assert.match(log.text!, /Apply complete! Resources: 2 added/);
assert(log.text!.includes("Created terraform_data.each[…]"));
assert(log.text!.includes("planned-value"), "Ordinary outputs should appear in run logs");
const search = { run: first, phase: "apply", search: "COMPLETE!" };
const matches = await agent.call("get_run_log", search);
assert.equal(matches.value.matches, 1);
assert.match(matches.text!, /^\d+:Apply complete!/m);

// A failed run is an answer to get_run, and a failure of the call that started it.
const broken = await agent.follow(
  await agent.start("start_run", { workspace: "jobs", type: "plan_only", message: "Try" }),
);
assert(broken.failed);
assert.equal(broken.value.failed_phase, "plan");
assert.equal(broken.value.planned, undefined);
assert.match(broken.text!, /Error: Invalid function argument[^]*main\.tf line 1/);
const explained = await agent.call("get_run", { run: broken.value.run });
assert(!explained.failed);
assert.equal(explained.text, broken.text);
await agent.refused("get_run_changes", { run: broken.value.run }, /did not finish/);
const failures = (await agent.call("list_runs", { workspace: "jobs", status: "errored" })).value;
assert.deepEqual(
  failures.runs.map((r: Json) => r.run),
  [broken.value.run],
);

// Without the Tasks extension the call returns at once.
await configure(web, webConfiguration("second-value"));
const plain = await connect(agentJwt, "2026-07-28", false);
const second = (await plain.call("start_run", { ...webRun, message: "Second run" })).value.run;
const changed = await agent.follow(second + ".plan");
assert.deepEqual(changed.value.planned, { add: 0, change: 1, destroy: 0 });
assert.deepEqual(changed.value.changed_since_last_apply, {
  run: first,
  configuration: true,
  variables: false,
});
await agent.call("cancel_run", { run: second, comment: "Not needed" });
const discarded = await agent.follow(second + ".apply");
assert.equal(discarded.value.status, "discarded");
assert.equal(discarded.value.decisions[0].by.agent, "Check agent 1.0");

// An agent that may only start runs cannot interrupt an apply.
const slow = await workspace("slow", staging);
await configure(
  slow,
  `resource "terraform_data" "x" {
  provisioner "local-exec" {
    command = "exec sleep 60"
  }
}
`,
);
await allow(slow, "start");
const applying = await apiRun(slow);
const status = async (id: string) => (await api("runs/" + id)).data.attributes.status;
while ((await status(applying)) !== "applying") {
  assert.notEqual(await status(applying), "errored");
  await sleep(200);
}
await agent.refused("cancel_run", { run: applying }, /does not let agents/);
await allow(slow, "approve");
await agent.call("cancel_run", { run: applying, comment: "Not needed" });
assert.equal((await agent.follow(applying + ".apply")).value.status, "canceled");

// Only a person approves a destroy run.
const destroy = await apiRun(web, { "is-destroy": true, "auto-apply": false });
assert.equal((await agent.follow(destroy + ".plan")).value.approval.agents_may_approve, false);
await agent.refused("approve_run", { run: destroy, comment: "Fine" }, /person/);
await agent.call("cancel_run", { run: destroy });

// A drift check is a run that can never apply. This output differs in every plan.
const clock = await workspace("clock", staging);
await configure(clock, 'output "now" { value = plantimestamp() }\n');
const baseline = await apiRun(clock);
await agent.follow(baseline + ".apply");
const still = await workspace("still", staging);
await configure(still, 'output "same" { value = 1 }\n');
const settled = await apiRun(still);
await agent.follow(settled + ".apply");
const { runId: quiet } = await dashboard(`drift/${still}/check`, "POST", undefined, 202);
await agent.follow(quiet + ".plan");
const { runId: check } = await dashboard(`drift/${clock}/check`, "POST", undefined, 202);
await until(() => drifted.heard.length > 0, "drift");
await until(() => failed.heard.length > 0, "poll");
assert.equal((await api("runs/" + unseen)).data.attributes.status, "applied");
const heard = ({ heard }: { heard: Json[] }) => heard.map(({ data }) => data.run);
assert.deepEqual(heard(created), [
  first,
  broken.value.run,
  second,
  applying,
  destroy,
  baseline,
  settled,
  quiet,
  check,
]);
assert.deepEqual(heard(applicable), [first, second, applying, destroy, baseline, settled]);
await applicable.subscription.cancel();
assert.deepEqual(heard(waiting), [first, second, destroy]);
assert.deepEqual(heard(failed), [broken.value.run]);
await failed.subscription.cancel();
assert.deepEqual(heard(completed), [first, second, applying, destroy, baseline, settled]);
assert.deepEqual(heard(drifted), [check]);
const { eventId, name, data } = waiting.heard[0];
assert.deepEqual(
  { eventId, name, data },
  {
    eventId: "run.needs_approval." + first,
    name: "run.needs_approval",
    data: { run: first, workspace_id: web },
  },
);
// They were sent when the run changed, and not found by the check once a minute.
for (const { delay } of [created, waiting, completed, drifted].flatMap(({ heard }) => heard))
  assert(delay < 5000, "An event took " + delay + " ms");

// Webhooks go to the hosts that an admin listed. The local stack sends them all
// to this receiver, with the host that it would have called.
const hook = "https://hooks.example.com/agent?key=address-key";
const receiving = await connect(agentJwt, "2026-07-28", true, { url: hook });
const accept = receiving.events.createWebhookHandler();
type Post = { host: string; path: string; id: string; body: Json; status: number };
let posts: Post[] = [];
let answer: "agent" | "refuse" | "redirect" = "agent";
const receiver = createServer(async (req, res) => {
  const raw = await body(req);
  const headers = new Headers(req.headers as Record<string, string>);
  const reply =
    answer === "agent"
      ? await accept(new Request(origin + req.url, { method: "POST", headers, body: raw }))
      : answer === "refuse"
        ? new Response("no")
        : new Response(null, { status: 307, headers: { Location: "/elsewhere" } });
  posts.push({
    host: headers.get("x-webhook-host")!,
    path: req.url!,
    id: headers.get("webhook-id")!,
    body: JSON.parse(raw),
    status: reply.status,
  });
  res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
}).listen(Number(receiverPort), "127.0.0.1");
receiver.unref();
const hosts = "agents/webhook-hosts/";
for (const host of [
  "localhost",
  "intranet",
  "127.0.0.1",
  "2130706433",
  "[::1]",
  "metadata.google.internal",
  "hooks.example.com:8443",
  new URL(origin).host,
])
  await dashboard(hosts + encodeURIComponent(host), "PUT", undefined, 422);
const byHook = (name: string, filter?: Json) => receiving.listen(name, filter, "webhook");
await assert.rejects(byHook("run.created"));
await dashboard(hosts + "other.example.com", "PUT", undefined, 204);
await receiving.events.list();
await rejected(byHook("run.created"), /admin can allow its host/);
assert.equal(posts.length, 0);
await dashboard(hosts + "HOOKS.example.com", "PUT", undefined, 204);
answer = "refuse";
await assert.rejects(byHook("run.created"));
assert.deepEqual(
  posts.map(({ body }) => body.type),
  ["verification"],
);
answer = "agent";
await rejected(byHook("run.created", { workspace: "db" }), /^Workspace not found/);
const hooked = await byHook("run.created");
posts = [];
await apiRun(db);
const sent = await apiRun(web, { "plan-only": true });
await until(() => hooked.heard.length > 0, "webhook");
assert.deepEqual(heard(hooked), [sent]);
assert(hooked.heard[0].delay < 5000);
assert.deepEqual(
  posts.map(({ host, path, status }) => ({ host, path, status })),
  [{ host: "hooks.example.com", path: "/agent?key=address-key", status: 200 }],
);
// A redirect is a failure. The same message comes again after five seconds.
answer = "redirect";
posts = [];
const late = await apiRun(web, { "plan-only": true });
await until(() => posts.length > 0, "redirected webhook");
const showsWebhooks = async () => (await dashboard("agents")).webhooks as Json[];
await sleep(500);
const [shown] = await showsWebhooks();
assert.deepEqual([shown.host, shown.state, shown.error], ["hooks.example.com", "retrying", "307"]);
answer = "agent";
await until(() => hooked.heard.length > 1, "repeated webhook");
assert.deepEqual(heard(hooked), [sent, late]);
assert.deepEqual(
  posts.map(({ path }) => path),
  ["/agent?key=address-key", "/agent?key=address-key"],
);
assert.equal(posts[0].id, posts[1].id);
// The page ends one webhook, and a host that is no longer listed ends all of its.
await byHook("run.failed");
posts = [];
await dashboard("agents/webhooks/" + shown.id, "DELETE", undefined, 204);
await until(() => posts.length > 0, "last webhook");
assert.equal(posts[0].body.type, "terminated");
assert.deepEqual(
  (await showsWebhooks()).map(({ type }) => type),
  ["run.failed"],
);
posts = [];
await dashboard(hosts + "hooks.example.com", "DELETE", undefined, 204);
assert.deepEqual(await showsWebhooks(), []);
await agent.follow((await apiRun(jobs)) + ".plan");
await sleep(1000);
assert.equal(posts.length, 0);
await dashboard(hosts + "hooks.example.com", "PUT", undefined, 204);
await byHook("run.completed");

// A run can bring its own variables. Agents hear that it does, not which values.
const own = await apiRun(web, {
  "plan-only": true,
  variables: [{ key: "plain", value: '"run-value"' }],
});
const ownVariables = (await agent.follow(own + ".plan")).value;
assert.equal(ownVariables.has_run_variables, true);
assert.equal(ownVariables.changed_since_last_apply.variables, true);

await agent.refused(
  "start_run",
  { ...webRun, targets: ["terraform_data.x"] },
  /Unrecognized key: "targets"/,
);
// Only the explicit log read includes the ordinary output, never the structured plan.
assert(!nonLogAnswers.some((answer) => answer.includes("planned-value")));
for (const secret of ["run-value", "plain-value", "secret-value", "instance-key"])
  assert(!answers.some((answer) => answer.includes(secret)), secret);

// Turning agents off ends every connection with its next request, and stops an
// approved run whose apply has not started.
const third = (await plain.call("start_run", { ...webRun, message: "Third run" })).value.run;
await agent.follow(third + ".plan");
await agent.start("approve_run", { run: third, comment: "Too late" });
await turn("agents/mine", false);
await rejected(agent.call("list_workspaces"), /turned off/);
await rejected(agent.tasks.get(planTask), /turned off/);
for (const { ended } of [created, waiting, completed, drifted])
  assert.match((await ended).message, /turned off/);
await until(() => posts.at(-1)?.body.type === "terminated", "end of the webhook");
assert.deepEqual(await showsWebhooks(), []);
let state: string;
do {
  await sleep(300);
  state = (await api("runs/" + third)).data.attributes.status;
} while (state === "confirmed" || state === "applying");
assert.equal(state, "errored");
// An agent that comes back hears what it missed.
const missed = await apiRun(web, { "plan-only": true });
await turn("agents/mine", true);
const resumed = await agent.listen("run.created", {}, "push", created.subscription.cursor);
await until(() => resumed.heard.length > 0, "missed event");
assert.deepEqual(heard(resumed), [missed]);
await resumed.subscription.cancel();
assert.deepEqual(heard(created).slice(-2), [own, third]);
assert.deepEqual(heard(drifted), [check]);
const stopped = await agent.follow(third + ".apply");
assert.equal(stopped.value.failed_phase, "apply");
await dashboard("agents/rules/" + staging, "DELETE", undefined, 204);
await agent.refused("get_run", { run: broken.value.run }, /^Run not found/);
await assert.rejects(agent.tasks.get(broken.value.run + ".plan"));

const events: Json[] = [];
for (let next: string | null = ""; next !== null;) {
  const page = await dashboard("audit" + (next && "?before=" + next));
  events.push(...page.events);
  next = page.next;
}
const recorded = events.filter(({ details }) => details.agent);
assert(recorded.every(({ details }) => details.agent === "Check agent 1.0"));
const record = (action: string, target: string, status?: number) =>
  assert(
    recorded.some(
      (e) => e.action === action && e.target === target && (!status || e.details.status === status),
    ),
    JSON.stringify([action, target, status, recorded.map((e) => [e.action, e.target, e.details])]),
  );
record("agent.connect", org, 403);
record("agent.get_workspace", web, 200);
record("agent.get_workspace", org, 404);
record("agent.start_run", first, 200);
record("agent.approve_run", first, 403);
record("agent.approve_run", first, 422);
record("agent.approve_run", first, 200);
record("agent.get_run_log", first, 200);
record("agent.events", "run.created", 200);
record("agent.events", "run.created", 403);
record("agent.events", "run.failed", 404);
for (const status of [200, 403, 502]) record("agent.webhook_added", "hooks.example.com", status);
assert.deepEqual(
  recorded.filter((e) => e.action === "agent.webhook_ended").map((e) => e.details.reason),
  ["access", "host", "removed"],
);
assert(!JSON.stringify(events).includes("address-key"));
await receiving.client.close();

import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import * as fc from "fast-check";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { observe, type Watching } from "../terroir-run/src/lifecycle.ts";

// Actions owner. An operator can confirm between polls. A later stale plan
// snapshot must never authorize a second attempt, even from an automatic job.
test("only the first approval opportunity can request an apply", async () => {
  await fc.assert(
    fc.property(
      fc.constantFrom("manual" as const, "speculative" as const, "automatic" as const),
      fc.array(fc.constantFrom("planning", "planned", "confirmed", "applying", "errored")),
      (mode, history) => {
        let watching: Watching = mode;
        let requests = 0;
        for (const status of history) {
          const step = observe(watching, status, true);
          if (step.kind === "approve") requests++;
          if (!("next" in step)) break;
          watching = step.next;
        }
        const first = history.find((status) => status !== "planning");
        expect(requests).toBe(Number(mode === "automatic" && first === "planned"));
      },
    ),
    { seed: 51709, numRuns: 500 },
  );
});

// Actions owner. Exercise the shipped entrypoints and runner files. The API
// suite cannot detect a manifest pointing to stale or missing client logic.
test("installed actions leave manual plans for review and never retry a lost approval", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(), "terroir-actions-"));
  const text = (name: string) => readFileSync(resolve(cwd, name), "utf8");
  const write = (name: string, value: string) => writeFileSync(resolve(cwd, name), value);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
    })
      .toString()
      .trim();
  const actions = resolve(import.meta.dirname, "..");
  const token = "tfc_ci_test";
  const start = Date.now();
  let now = start;
  const exchange = "/api/v1/ci/token-exchange";
  const approvals: (string | undefined)[] = [];
  let disruption: "poll" | "refresh" | "maintenance" | "recheck" | "done" = "poll";
  let cleanup = false;
  let cancellations = 0;
  let head = "";
  let moved = ""; // The head of main once a plan exists.
  let uploaded = ""; // The head of main once the configuration is uploaded.
  let discards = 0;
  let origin = "";
  const bodies: Record<string, string> = {};
  const headers: Record<string, string | undefined> = {};
  const upload = "/signed/test/configuration-versions/cv-a/upload";
  let archive = Buffer.alloc(0);
  const server = createServer();
  try {
    git("init", "-q");
    write("main.tf", "terraform {}");
    write(".terraform.lock.hcl", "# lock");
    write("private.txt", "credential");
    write(".terraformignore", "private.txt");
    write("a.tfstate", "secret");
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
    write("main.tf", "uncommitted");
    const sha = git("rev-parse", "HEAD");
    head = sha;
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-days",
        "1",
        "-keyout",
        "key",
        "-out",
        "cert",
      ],
      { cwd, stdio: "ignore" },
    );
    server.setSecureContext({ key: text("key"), cert: text("cert") });
    server.on("request", async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const path = req.url!.replace(/^\/api\/v2\//, "");
      headers[path] = req.headers.authorization;
      bodies[path] = bytes.toString();
      const reply = (value: unknown) => res.end(JSON.stringify(value));
      if (
        path === "/jwt?audience=" + encodeURIComponent(origin) &&
        req.headers.authorization === "Bearer proof"
      )
        return reply({ value: "signed.jwt." + now });
      if (
        path === "/github/repos/owner/repo/git/ref/heads/main" &&
        req.headers.authorization === "Bearer job"
      ) {
        if (!head) return res.writeHead(404).end();
        return reply({ ref: "refs/heads/main", object: { type: "commit", sha: head } });
      }
      if (
        path === exchange &&
        !req.headers.authorization &&
        JSON.parse(bodies[path]).jwt === "signed.jwt." + now
      ) {
        const { permission, ttl_seconds } = JSON.parse(bodies[path]);
        if (now !== start && disruption === "refresh") {
          disruption = "maintenance";
          now++; // The next exchange must use a new proof.
          return res.writeHead(429).end();
        }
        return reply({
          token: now === start ? token : token + "_renewed",
          token_id: "at-" + now,
          subject_id: "ci-" + "a".repeat(64),
          ttl_seconds,
          expires_at: new Date(now + ttl_seconds * 1000).toISOString(),
          granted_permission: permission,
          scope: { organization: "org", workspace_id: "ws-a" },
        });
      }
      if (path === upload && req.method === "PUT") {
        archive = bytes;
        head = uploaded || head;
        return res.end();
      }
      if (path === "plans/plan-a" && JSON.parse(bodies[exchange]).permission === "apply") {
        // Leave 20 seconds on the original grant just before confirmation.
        now = start + 880_000;
        head = moved || head;
        write("clock", String(now));
      }
      if (path === "runs/run-a/actions/apply" && req.method === "POST") {
        if (disruption === "maintenance") {
          disruption = "recheck";
          return res.writeHead(503, { "X-Terroir-Admission": "paused" }).end();
        }
        if (disruption !== "done") return res.writeHead(409).end();
        approvals.push(req.headers.authorization);
        return res.destroy(); // Accepted, but no response headers reached the job.
      }
      if (path === "runs/run-a/actions/discard" && req.method === "POST") {
        // The first request meets maintenance and never reaches the run.
        if (discards++) return res.writeHead(202).end();
        return res.writeHead(503, { "X-Terroir-Admission": "paused" }).end();
      }
      if (path === "runs/run-a/actions/cancel" && req.method === "POST") {
        cancellations++;
        return res.end();
      }
      if (req.method === "GET" && path === "runs/run-a") {
        if (JSON.parse(bodies[exchange]).permission === "apply" && disruption === "poll") {
          disruption = "refresh";
          return res.writeHead(503).end();
        }
        if (disruption === "recheck") disruption = "done";
        const planOnly = JSON.parse(bodies.runs).data.attributes["plan-only"];
        return reply({
          data: {
            id: "run-a",
            attributes: {
              "plan-only": planOnly,
              actions: { "is-confirmable": !planOnly, "is-cancelable": cleanup },
              status: cleanup
                ? "planning"
                : planOnly
                  ? "planned_and_finished"
                  : discards > 1
                    ? "discarded"
                    : "planned",
            },
            relationships: { plan: { data: { id: "plan-a" } } },
          },
        });
      }
      const resources: Record<string, [string, unknown]> = {
        "organizations/org/workspaces/app": ["ws-a", { "execution-mode": "remote" }],
        "workspaces/ws-a/configuration-versions": ["cv-a", { "upload-url": origin + upload }],
        "configuration-versions/cv-a": [
          "cv-a",
          { status: archive.length ? "uploaded" : "errored" },
        ],
        runs: ["run-a", {}],
        "plans/plan-a": [
          "plan-a",
          {
            status: "finished",
            "resource-additions": 2,
            "has-changes": true,
            log: "::error::unsafe",
          },
        ],
      };
      if (!resources[path]) {
        res.statusCode = 403;
        return res.end();
      }
      const [id, attributes] = resources[path];
      return reply({ data: { id, attributes } });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const host = "127.0.0.1:" + address.port;
    origin = "https://" + host;
    const env: Record<string, string> = {
      PATH: process.env.PATH!,
      HOME: cwd,
      NODE_EXTRA_CA_CERTS: resolve(cwd, "cert"),
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "proof",
      ACTIONS_ID_TOKEN_REQUEST_URL: origin + "/jwt",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_WORKSPACE: cwd,
      GITHUB_ACTOR: "actor",
      GITHUB_RUN_ID: "1",
      GITHUB_API_URL: origin + "/github",
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: resolve(cwd, "out"),
      GITHUB_STEP_SUMMARY: resolve(cwd, "summary"),
      GITHUB_STATE: resolve(cwd, "state"),
      INPUT_HOSTNAME: host,
      INPUT_ORGANIZATION: "org",
      INPUT_WORKSPACE: "app",
      "INPUT_GITHUB-TOKEN": "job",
      "INPUT_EXPORT-TF-TOKEN": "false",
    };
    const run = async (action: string, entry = "main") => {
      const folder = resolve(actions, "terroir-" + action);
      const { runs } = parse(readFileSync(resolve(folder, "action.yml"), "utf8"));
      expect(runs.using).toBe("node24");
      const state: Record<string, string> = {};
      cleanup = entry === "post";
      if (cleanup) {
        // Replay the runner's saved state as a cancellation during planning.
        expect(runs["post-if"]).toBe("cancelled()");
        for (const [, key, , value] of text("state").matchAll(/^(\w+)<<(.+)\n(.+)\n\2$/gm))
          state["STATE_" + key] = value;
      }
      return promisify(execFile)(process.execPath, [resolve(folder, runs[entry])], {
        cwd,
        env: { ...env, ...state },
        timeout: 5000,
      });
    };
    expect((await run("auth")).stdout).toContain("::add-mask::" + token);
    expect(text("out")).toContain(token);
    let previous: Buffer | undefined;
    for (const permission of ["plan", "queue", "apply"]) {
      for (const file of ["state", "out", "summary"]) write(file, "");
      archive = Buffer.alloc(0);
      const plan = permission === "plan";
      env.INPUT_MODE = plan ? "plan" : "apply";
      if (permission === "apply") {
        write("clock", String(now));
        write(
          "clock.cjs",
          "const fs = require('node:fs'); Date.now = () => Number(fs.readFileSync('clock', 'utf8'));",
        );
        env.NODE_OPTIONS = "--require=./clock.cjs";
        env["INPUT_AUTO-APPROVE"] = "true";
        await expect(run("run")).rejects.toMatchObject({ code: 1 });
        expect(approvals).toEqual(["Bearer " + token + "_renewed"]);
        expect(text("out")).toMatch(/^status(?:=|<<.+\n)incomplete$/m);
      } else {
        expect((await run("run")).stdout).not.toContain("unsafe");
        expect(text("summary")).toContain(plan ? "planned_and_finished" : "Waiting for review");
      }
      expect(JSON.parse(bodies[exchange]).permission).toBe(permission);
      expect(
        JSON.parse(bodies["workspaces/ws-a/configuration-versions"]).data.attributes.speculative,
      ).toBe(plan);
      expect(archive.length).toBeGreaterThan(0);
      expect(headers[upload]).toBeUndefined();
      expect(headers.runs).toBe("Bearer " + token);
      expect(JSON.parse(bodies.runs).data.attributes).toMatchObject({
        "plan-only": plan,
        "auto-apply": false,
      });
      expect(text("summary")).toContain("/workspaces/ws-a/runs/run-a");
      expect(text("summary")).toContain("https://github.com/owner/repo/commit/" + sha);
      expect(text("out")).toContain("| 2 |");
      expect(text("state") + text("out") + text("summary")).not.toContain(token);
      expect(text("summary") + text("out")).not.toContain("unsafe");
      if (previous) expect(archive).toEqual(previous);
      previous = archive;
      if (permission !== "apply") {
        if (!plan) expect(text("state")).toBe("");
        cancellations = 0;
        expect((await run("run", "post")).stdout).not.toContain("::warning::");
        expect(cancellations).toBe(plan ? 1 : 0);
      }
    }
    const tar = (flags: string, ...args: string[]) =>
      execFileSync("tar", [flags, "-", ...args], { input: archive }).toString();
    expect(tar("-tzf").trim().split("\n")).toEqual([
      ".terraform.lock.hcl",
      ".terraformignore",
      "main.tf",
    ]);
    expect(tar("-xOzf", "main.tf")).toBe("terraform {}");

    // GitHub starts a job again with its original commit. After a newer merge
    // that commit must not reach the workspace unless the caller allows it.
    const newer = "b".repeat(40);
    head = newer;
    delete bodies[exchange];
    for (const [action, auto] of [
      ["auth", "false"],
      ["run", "false"],
      ["run", "true"],
    ]) {
      env.INPUT_PERMISSION = "queue";
      env["INPUT_AUTO-APPROVE"] = auto;
      await expect(run(action)).rejects.toMatchObject({
        stdout: expect.stringContaining("main has a newer commit"),
      });
      expect(bodies[exchange]).toBeUndefined();
    }
    // An unknown head is no permission to continue.
    head = "";
    await expect(run("run")).rejects.toMatchObject({
      stdout: expect.stringContaining("Could not read the newest commit"),
    });
    expect(bodies[exchange]).toBeUndefined();
    head = newer;
    env["INPUT_AUTO-APPROVE"] = "false";
    env["INPUT_ALLOW-OUTDATED-COMMIT"] = "true";
    await run("auth");
    await run("run");
    expect(JSON.parse(bodies[exchange]).permission).toBe("queue");
    env["INPUT_ALLOW-OUTDATED-COMMIT"] = "false";

    // A merge during the upload. No run may be created.
    head = sha;
    uploaded = newer;
    delete bodies.runs;
    await expect(run("run")).rejects.toMatchObject({
      stdout: expect.stringContaining("main has a newer commit"),
    });
    expect(bodies.runs).toBeUndefined();
    uploaded = "";

    // A merge while the plan runs. The plan must neither apply nor stay in the
    // way of the newer job.
    head = sha;
    moved = newer;
    env["INPUT_AUTO-APPROVE"] = "true";
    write("out", "");
    await expect(run("run")).rejects.toMatchObject({ code: 1 });
    expect(discards).toBe(2);
    expect(approvals).toHaveLength(1);
    expect(text("out")).toMatch(/^status(?:=|<<.+\n)discarded$/m);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

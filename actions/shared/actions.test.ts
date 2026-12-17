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
test("installed actions keep plan-only and owner handoff distinct", async () => {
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
        return reply({ value: "signed.jwt.test" });
      if (
        path === "/api/v1/ci/token-exchange" &&
        !req.headers.authorization &&
        JSON.parse(bodies[path]).jwt === "signed.jwt.test"
      )
        return reply({
          token,
          token_id: "at-id",
          subject_id: "ci-" + "a".repeat(64),
          ttl_seconds: 900,
          expires_at: new Date(Date.now() + 900_000).toISOString(),
          granted_permission: JSON.parse(bodies[path]).permission,
          scope: { organization: "org", workspace_id: "ws-a" },
        });
      if (path === upload && req.method === "PUT") {
        archive = bytes;
        return res.end();
      }
      if (req.method === "GET" && path === "runs/run-a") {
        const planOnly = JSON.parse(bodies.runs).data.attributes["plan-only"];
        return reply({
          data: {
            id: "run-a",
            attributes: {
              "plan-only": planOnly,
              actions: { "is-confirmable": !planOnly },
              status: planOnly ? "planned_and_finished" : "planned",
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
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: resolve(cwd, "out"),
      GITHUB_STEP_SUMMARY: resolve(cwd, "summary"),
      GITHUB_STATE: resolve(cwd, "state"),
      INPUT_HOSTNAME: host,
      INPUT_ORGANIZATION: "org",
      INPUT_WORKSPACE: "app",
      "INPUT_EXPORT-TF-TOKEN": "false",
    };
    const run = async (action: string, entry = "main") => {
      const folder = resolve(actions, "terroir-" + action);
      const { runs } = parse(readFileSync(resolve(folder, "action.yml"), "utf8"));
      expect(runs.using).toBe("node24");
      return promisify(execFile)(process.execPath, [resolve(folder, runs[entry])], {
        cwd,
        env,
        timeout: 5000,
      });
    };
    expect((await run("auth")).stdout).toContain("::add-mask::" + token);
    expect(text("out")).toContain(token);
    let previous: Buffer | undefined;
    for (const mode of ["plan", "apply"]) {
      for (const file of ["state", "out", "summary"]) write(file, "");
      archive = Buffer.alloc(0);
      env.INPUT_MODE = mode;
      const { stdout } = await run("run");
      const plan = mode === "plan";
      expect(JSON.parse(bodies["/api/v1/ci/token-exchange"]).permission).toBe(
        plan ? "plan" : "queue",
      );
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
      expect(text("summary")).toContain(plan ? "planned_and_finished" : "Waiting for review");
      expect(text("summary")).toContain("/workspaces/ws-a/runs/run-a");
      expect(text("summary")).toContain("https://github.com/owner/repo/commit/" + sha);
      expect(text("out")).toContain("| 2 |");
      expect(text("state") + text("out") + text("summary")).not.toContain(token);
      expect(stdout + text("summary") + text("out")).not.toContain("unsafe");
      if (previous) expect(archive).toEqual(previous);
      previous = archive;
      if (!plan) {
        expect(text("state")).toBe("");
        expect((await run("run", "post")).stdout).toBe("");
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
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

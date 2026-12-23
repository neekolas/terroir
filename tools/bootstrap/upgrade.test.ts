import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { upgrade, type UpgradeOptions } from "./upgrade.ts";
import type { GatewayGrant } from "./upgrade-api.ts";

const digest = "a".repeat(64);

function installation(running = "0.0.2") {
  const operation = {
    id: "upgrade-example",
    revision: 3,
    phase: "verifying",
    workspaceId: "ws-bootstrap",
    release: "0.0.2",
    releaseDigest: digest,
    configDigest: digest,
    configurationId: "cv-example",
    runId: "run-example",
    gatewayDigest: digest,
  };
  const grant = (name: string): GatewayGrant => ({
    workspaceId: "ws-" + name,
    projectId: "prj-example",
    phase: "plan",
    audience: `terroir:acme:apps:${name}:plan`,
    aws: { roleArn: "arn:aws:iam::123456789012:role/" + name },
    gcp: null,
    enabled: true,
    needsRevocation: false,
    state: "enabled",
  });
  const grants = ["healthy", "refused", "hanging", "lost", "flaky"].map(grant);
  const set = (g: GatewayGrant, state: string) =>
    Object.assign(g, { state, enabled: state === "enabled" });
  let version = "0.0.1";
  let finished = false;
  let flakes = 1;
  async function request(path: string, init?: RequestInit) {
    const method = init?.method ?? "GET";
    if (path === "/api/v1/admin/upgrade") {
      if (method === "POST") {
        // The service refuses to finish while a grant check is pending.
        if (grants.some((g) => g.state === "verifying")) return new Response(null, { status: 409 });
        finished = true;
      }
      return Response.json({
        running,
        upgrade: finished ? null : operation,
        completed: finished ? { ...operation, phase: "complete" } : null,
      });
    }
    if (path === "/api/v1/admin/gateway")
      return Response.json({ data: { digest, version, grants } });
    const target = grants.find((g) => path.includes("/" + g.workspaceId + "/"))!;
    if (method === "DELETE") {
      set(target, "disabled");
      return Response.json({ data: { enabled: false } });
    }
    const name = target.workspaceId.slice(3);
    if (name === "refused" || (name === "flaky" && flakes-- > 0))
      return new Response(null, { status: 502 });
    if (name === "hanging") {
      set(target, "verifying");
      throw new TypeError("timeout");
    }
    set(target, "enabled");
    if (name === "lost") throw new TypeError("connection lost");
    return Response.json({ data: { enabled: true } });
  }
  const vault = mkdtempSync(join(tmpdir(), "terroir-upgrade-"));
  const unexpected = async () => {
    throw new Error("Unexpected step");
  };
  const options: UpgradeOptions = {
    origin: "https://tf.example.org",
    workspaceId: "ws-bootstrap",
    request,
    version: "0.0.2",
    releaseDigest: digest,
    vault,
    platformRoot: "/platform",
    dryRun: false,
    resume: true,
    prepare: async () => [],
    refresh: unexpected,
    archive: unexpected,
    deployCore: unexpected,
    async deployGateway(expected) {
      version = "0.0.2";
      return expected;
    },
    report() {},
  };
  return { grants, set, options, vault, finished: () => finished };
}

// Organization members. One cloud account that refuses its check must not hold
// everyone in maintenance, and the owner must learn which access stayed off.
test("an upgrade finishes without the cloud access that fails and names it", async () => {
  const { grants, set, options, vault, finished } = installation();
  const enabled = () => grants.filter((g) => g.enabled).map((g) => g.workspaceId);
  try {
    const result = await upgrade(options);
    expect(result).toMatchObject({ phase: "online", blockers: [] });
    expect(finished()).toBe(true);
    expect(enabled()).toEqual(["ws-healthy", "ws-lost", "ws-flaky"]);
    const text = result.warnings?.join("\n");
    expect(text).toMatch(
      /ws-refused \(terroir:acme:apps:refused:plan\)[^]*ws-hanging \(terroir:acme:apps:hanging:plan\)[^]*tf\.example\.org\/oidc/,
    );
    expect(text).not.toMatch(/ws-(healthy|lost|flaky)/);
    // The owner repaired one of them. A repeated command reports what is still off.
    set(grants[1], "enabled");
    const again = (await upgrade(options)).warnings?.join("\n");
    expect(again).toMatch(/ws-hanging/);
    expect(again).not.toMatch(/ws-refused/);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
}, 20000);

// Owner terminal. The release a server reports is printed by status.
// An older release stops at a resource that only a newer one knows.
test("a release prepares nothing while the upgrade to another one is in progress", async () => {
  const { grants, options, vault } = installation();
  grants.length = 0;
  const prepared: boolean[] = [];
  const prepare = async (beforeCore: boolean) => {
    prepared.push(beforeCore);
    return [];
  };
  const newer = { ...options, prepare, version: "0.0.3" };
  try {
    expect((await upgrade({ ...newer, resume: false })).blockers).toHaveLength(1);
    await expect(upgrade(newer)).rejects.toThrow("Upgrade changed");
    expect(prepared).toEqual([]);
    // Now it is too late to tell the core about a new resource.
    await upgrade({ ...options, prepare });
    expect(prepared).toEqual([false]);
  } finally {
    rmSync(vault, { recursive: true });
  }
});

test("a release with terminal control characters is refused", async () => {
  const { options, vault } = installation("0.0.2\u001b[2J\nNext   run this");
  try {
    await expect(upgrade({ ...options, resume: false, statusOnly: true })).rejects.toThrow(
      "running Terroir version",
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

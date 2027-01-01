import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import {
  initialize,
  readInstallation,
  writeInstallation,
} from "../../../../tools/bootstrap/scaffold.ts";
import { releaseIdentity } from "../../../../tools/bootstrap/runtime.ts";
import { demoApis, demoInventory } from "./demo.ts";
import { migrate } from "./command.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  homedir: () => process.env.TEST_MIGRATION_HOME!,
}));
vi.mock("../../../../tools/bootstrap/runtime.ts", () => ({
  releaseIdentity: () => ({
    version: "0.0.1",
    source: "checkout",
    publicKey: null,
    digest: "0".repeat(64),
  }),
}));

test("terminal generation and resumable transfer use the same reviewed installation and Terraform output", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), "terroir-terminal-"));
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  vi.stubEnv("TEST_MIGRATION_HOME", home);
  vi.stubEnv("TERROIR_SOURCE_TOKEN", "source-test");
  vi.stubEnv("TERROIR_SOURCE_HOST", "app.terraform.io");
  vi.stubEnv("TERROIR_OWNER_TOKEN", "tfc_u_example.testing");
  vi.stubEnv("TERROIR_OWNER_HOST", "tf.acme.example");
  const root = join(home, "installed");
  await initialize(
    root,
    releaseIdentity(),
    {
      hostname: "tf.acme.example",
      org: "acme",
      owner: "test@example.org",
      recovery: "cloudflare-only",
    },
    true,
  );
  const config = readInstallation(root);
  const id = "1".repeat(32);
  const fingerprint = "b".repeat(64);
  writeInstallation(root, {
    ...config,
    cloud: {
      account: id,
      idp: id,
      zone: id,
      team: "example.cloudflareaccess.com",
      fingerprint,
      deployed: true,
    },
  });

  const data = demoInventory();
  const ws = data.workspaces[0];
  data.workspaces = [ws];
  const { source, destination, targets } = demoApis(data);
  const asDocument = (data: unknown) => Response.json({ data });
  let output = "",
    uploads = 0,
    mutations = 0;
  const mock: typeof fetch = async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    const api = origin === source.endpoint.origin ? source : destination;
    expect(origin).toBe(api.endpoint.origin);
    const auth = new Headers(init?.headers).get("authorization");
    if (init?.method === "PUT") {
      expect(auth).toBeNull();
      await api.upload(String(url), init.body as Uint8Array);
      uploads++;
      return new Response(null, { status: 204 });
    }
    expect(auth).toBe(api === source ? "Bearer source-test" : "Bearer tfc_u_example.testing");
    if (pathname === "/api/v1/admin/install")
      return Response.json({
        installationId: config.id,
        fingerprint,
        workspaceId: "ws-boot",
        configurationId: "cv-install",
        runId: "run-one",
        verifyRunId: "run-two",
        verified: true,
      });
    const path = pathname.slice("/api/v2".length);
    if (path === "/workspaces/ws-boot/current-state-version-outputs")
      return asDocument([
        {
          id: "wsout-test",
          type: "state-version-outputs",
          attributes: { name: output, value: targets, sensitive: false },
        },
      ]);
    if (path === "/organizations/acme")
      return asDocument({ type: "organizations", id: "acme", attributes: {} });
    if (path.endsWith("/projects"))
      return asDocument(
        data.projects.map((p) => ({ id: p.id, type: "projects", attributes: { name: p.name } })),
      );
    if (path.endsWith("/teams")) return asDocument([]);
    if (path.endsWith("/workspaces")) return asDocument([await source.get("/workspaces/" + ws.id)]);
    if (path.endsWith("/download"))
      return new Response(Buffer.from(await api.download(String(url), 1e6)));
    if (init?.method === "POST") {
      mutations++;
      return asDocument(
        await api.post(path, init.body ? JSON.parse(String(init.body)) : undefined),
      );
    }
    if (/\/(vars|runs|staged-states|state-versions)$/.test(path))
      return asDocument(await api.list(path));
    const row = await api.get(path);
    return row ? asDocument(row) : new Response(null, { status: 404 });
  };
  vi.stubGlobal("fetch", mock);
  const args = [root, "--from", "app.terraform.io", "--organization", "acme"];
  const generated = await migrate([...args, "--generate"], true, Error);
  expect(generated.phase).toBe("generated");
  const hcl = readFileSync(join(root, generated.files![0]), "utf8");
  expect(hcl).toContain('terraform_version = "1.16.7"');
  const transfer = [...args, "--resume", "--transfer", "--writers-stopped"];
  await expect(migrate(transfer, true, Error)).rejects.toThrow("No matching output");
  expect(mutations).toBe(0);
  output = /output "(\w+_workspace_ids)"/.exec(hcl)![1];
  const done = await migrate(transfer, true, Error);
  expect(done.phase).toBe("verified");
  expect(await migrate(transfer, true, Error)).toEqual(done);
  expect(uploads).toBe(1);
  expect(JSON.stringify(done)).not.toMatch(/tfc_u_|source-test|terraform_data/);
});

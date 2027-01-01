import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { api, inventory, unsupportedVersion, patchUpgrade } from "./source.ts";
import { MigrationError, type Resource } from "./model.ts";

const endpoint = { origin: "https://tfe.example", org: "acme", token: "private-token" };
const artifact = "https://storage.example/private-link";
function fixture(name: string) {
  const path = new URL(`../../../../tests/fixtures/python-tfe/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")).data;
}

test("an inventory joins paged projects, keeps empty projects and lists only safe metadata", async () => {
  const projects: Resource[] = fixture("projects");
  const [ws, empty]: Resource[] = fixture("workspaces");
  const [head]: Resource[] = fixture("state-versions");
  const other: Resource = fixture("workspace");
  const project = { data: { id: projects[0].id } };
  const workspaces = [ws, empty].map((row) => ({
    ...row,
    attributes: {
      ...row.attributes,
      "terraform-version": "1.17.3",
      permissions: { "can-read-state-versions": true },
    },
    relationships: {
      project,
      "current-state-version": { data: row.id === ws.id ? { id: head.id } : null },
    },
  }));
  const all = await inventory(
    api(endpoint, async (url, options) => {
      const u = new URL(String(url));
      expect(u.origin).toBe(endpoint.origin);
      expect(options?.method).toBe("GET");
      const path = u.pathname.slice("/api/v2".length);
      if (path === "/organizations/acme")
        return Response.json({
          data: {
            id: "acme",
            type: "organizations",
            attributes: {},
            relationships: { "default-project": project },
          },
        });
      if (path === "/organizations/acme/projects") {
        const page = Number(u.searchParams.get("page[number]"));
        return Response.json({
          data: [projects[page - 1]],
          meta: { pagination: { "next-page": page === 1 ? 2 : null, "total-count": 2 } },
          links: { next: page === 1 ? "https://untrusted.example/" : null },
        });
      }
      if (path === "/organizations/acme/workspaces")
        return Response.json({ data: [...workspaces, other] });
      if (path === "/organizations/acme/teams")
        return Response.json({
          data: [{ type: "teams", id: "team-1", attributes: { name: "Infra" } }],
        });
      if (
        path === "/state-versions" &&
        u.searchParams.get("filter[workspace][name]") === empty.attributes.name
      )
        return Response.json({ data: [] });
      if (path === `/workspaces/${ws.id}/current-state-version`)
        return Response.json({ data: head });
      if (path.endsWith("/vars"))
        return Response.json({
          data: [
            {
              type: "vars",
              id: "var-1",
              attributes: { key: "API_KEY", sensitive: true, value: "sensitive-value" },
            },
          ],
        });
      if (path.endsWith("/runs"))
        return Response.json({
          data: path.includes(other.id)
            ? [{ type: "runs", id: "run-1", attributes: { status: "pending" } }]
            : [],
        });
      return new Response(null, { status: 404 });
    }),
  );
  expect(all.projects).toEqual([
    { id: "prj-123", name: "Test Project 1", isDefault: true },
    { id: "prj-456", name: "Test Project 2", isDefault: false },
  ]);
  expect(all.teams).toEqual([{ id: "team-1", name: "Infra" }]);
  const [first, second, third] = all.workspaces;
  expect(first).toMatchObject({
    projectId: "prj-123",
    stateId: "sv-1",
    serial: 9,
    mode: "local",
    blockers: [],
  });
  expect(first.warnings.join(" ")).toContain("API_KEY");
  expect(second).toMatchObject({ stateId: null, mode: "remote" });
  expect(second.blockers.join(" ")).toContain("source lock");
  expect(third.blockers).toContain(unsupportedVersion);
  expect(third.blockers.join(" ")).toMatch(/project.*pending runs.*verify current state/i);
  expect(third.warnings.join(" ")).toContain("VCS");
  expect(JSON.stringify(all)).not.toMatch(/sensitive-value|https:|private-token|ot-123/);
});

test("a source 404 cannot make hidden state look like an empty workspace", async () => {
  const [project] = fixture("projects");
  const [row] = fixture("workspaces");
  const [head, pending] = fixture("state-versions");
  for (const [permission, current] of [
    [false, null],
    [undefined, null],
    [true, pending],
    [true, null],
  ]) {
    const source = api(endpoint, async (url) => {
      const path = new URL(String(url)).pathname;
      const response = (data: unknown) => Response.json({ data });
      if (path.endsWith("/acme"))
        return response({ id: "acme", type: "organizations", attributes: {} });
      if (path.endsWith("/projects")) return response([project]);
      if (path.endsWith("/workspaces"))
        return response([
          {
            ...row,
            attributes: {
              ...row.attributes,
              "terraform-version": "1.17.3",
              permissions: { "can-read-state-versions": permission },
            },
            relationships: {
              project: { data: { id: project.id } },
              "current-state-version": { data: null },
            },
          },
        ]);
      if (path.endsWith("/current-state-version"))
        return current ? response(current) : new Response(null, { status: 404 });
      if (path.endsWith("/state-versions")) return response([head]);
      return response([]);
    });
    expect((await inventory(source)).workspaces[0].blockers.join(" ")).toMatch(/state/i);
  }
});

test.each(["state-version", "null-resource"])(
  "download authenticates only the API hop and preserves raw go-tfe %s bytes",
  async (name) => {
    const bytes = readFileSync(
      new URL("../../../../tests/fixtures/go-tfe/" + name + ".json", import.meta.url),
    );
    const requests: [string, string | null][] = [];
    const client = api(
      endpoint,
      async (url, init) => {
        requests.push([String(url), new Headers(init?.headers).get("Authorization")]);
        return requests.length === 1 ? Response.redirect(artifact, 307) : new Response(bytes);
      },
      ["storage.example"],
    );
    const url = endpoint.origin + "/api/v2/state-versions/sv-1/download";
    expect(await client.download(url, bytes.length)).toEqual(bytes);
    await client.upload(endpoint.origin + "/signed/upload", bytes);
    expect(requests).toEqual([
      [url, "Bearer private-token"],
      [artifact, null],
      [endpoint.origin + "/signed/upload", null],
    ]);
  },
);

test("redirects, oversized streams, server bodies and transport errors cannot disclose state or credentials", async () => {
  let count = 0;
  const client = api(endpoint, async (url, init) => {
    count++;
    if (init?.method === "POST") return new Response("private-body", { status: 404 });
    if (String(url).includes("overflow")) return new Response("private-body");
    if (String(url).includes("invalid")) return new Response("{private-body");
    if (String(url).includes("network")) throw new Error("private-link");
    return Response.redirect(artifact);
  });
  expect(() => api({ ...endpoint, origin: "http://unsafe.example" })).toThrow(MigrationError);
  expect(() => api({ ...endpoint, origin: "https://private-token@unsafe.example" })).toThrow(
    MigrationError,
  );
  await expect(client.get("//evil.example")).rejects.toThrow(MigrationError);
  await expect(client.upload(artifact, new Uint8Array())).rejects.toThrow(MigrationError);
  expect(count).toBe(0);
  for (const request of [
    client.get("/redirect"),
    client.post("/missing"),
    client.get("/network"),
    client.get("/invalid"),
    client.download(endpoint.origin + "/overflow", 4),
    client.download(endpoint.origin + "/signed", 200),
  ]) {
    await expect(request).rejects.toThrow(MigrationError);
    await expect(request).rejects.not.toThrow(/private-|https:/);
  }
  expect(count).toBe(6);
});

test("HCP artifact hosts are allowed only for their corresponding HCP source", async () => {
  const url = "https://archivist.terraform.io/v1/object/private-link";
  const calls: (string | null)[] = [];
  const fetcher: typeof fetch = async (_, init) => {
    calls.push(new Headers(init?.headers).get("Authorization"));
    return new Response("data");
  };
  await expect(api(endpoint, fetcher).download(url, 4)).rejects.toThrow(MigrationError);
  const cloud = api({ ...endpoint, origin: "https://app.terraform.io" }, fetcher);
  await cloud.download(url, 4);
  expect(calls).toEqual([null]);
});

test("patch upgrades accept older exact releases only within one minor line", () => {
  expect(patchUpgrade("1.14.0")).toBe("1.14.9");
  expect(patchUpgrade("1.15.6")).toBe("1.15.9");
  expect(patchUpgrade("1.16.1")).toBe("1.16.7");
  for (const value of ["1.14.9", "1.16.10", "~> 1.14.0", "latest", "1.15.0-beta", "1.13.9"])
    expect(patchUpgrade(value)).toBeUndefined();
});

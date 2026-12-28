import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "vitest";

test("an ambiguous upgrade approval fails closed without echoing arguments", () => {
  // Node normally keeps the last flag and includes invalid arguments in parse errors.
  const cli = resolve(import.meta.dirname, "cli.ts");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "upgrade",
      ".",
      "--resume",
      "--approve",
      "run-first",
      "--approve",
      "run-second",
      "--json",
    ],
    { env: {}, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(2);
  expect(result.stdout + result.stderr).not.toMatch(/run-first|run-second/);
  expect(JSON.parse(result.stdout)).toMatchObject({
    phase: "usage",
    nextCommand: "terroir upgrade --help",
  });
});

test.each([
  ["init", "--starter", "workspace"],
  ["install", "--recovery-file", "/private/example.key"],
])("%s rejects removed option %s", (command, flag, value) => {
  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, "cli.ts"), command, ".", flag, value, "--json"],
    { env: {}, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).phase).toBe("usage");
});

test("agents can check Zero Trust without a project, prompts or provider secrets in JSON", () => {
  const account = "a".repeat(32);
  const idp = "b".repeat(32);
  const mock = `
    globalThis.fetch = async (url, options) => {
      if (options.method !== "GET") throw Error();
      const base = "https://api.cloudflare.com/client/v4/accounts/${account}/access/";
      const result = url === base + "organizations" ?
        { auth_domain: "acme.cloudflareaccess.com" } :
        url === base + "identity_providers" ?
        [{type:"google",id:"${idp}",config:{client_secret:"private"}},{type:"oidc",id:"${"c".repeat(32)}"}] : undefined;
      return Response.json({success:true,result});
    };
  `;
  const run = (
    args: string[],
    env: Record<string, string> = { CLOUDFLARE_API_TOKEN: "synthetic" },
  ) => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(mock),
        resolve(import.meta.dirname, "cli.ts"),
        "check-login",
        ...args,
        "--json",
      ],
      { env, encoding: "utf8", timeout: 5000 },
    );
    expect(result.stdout + result.stderr).not.toMatch(/private|synthetic|client_secret/);
    return [result.status, JSON.parse(result.stdout)];
  };
  expect(run([])).toMatchObject([2, { phase: "usage" }]);
  expect(run(["--account", account], {})).toMatchObject([3, { phase: "blocked" }]);
  expect(run(["--account", account])).toMatchObject([3, { phase: "blocked" }]);
  expect(run(["--account", account, "--idp", idp])).toMatchObject([
    0,
    {
      phase: "login-configured",
      login: {
        account,
        team: "acme.cloudflareaccess.com",
        idp,
        type: "google",
      },
    },
  ]);
});

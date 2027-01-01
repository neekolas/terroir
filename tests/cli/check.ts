// Run inside tools/lane.ts alongside cf dev, with APP_ORIGIN=https://127.0.0.1:$TERROIR_TLS_PORT.
// node tests/cli/check.ts [login|local|remote] [version] uses TERROIR_ORG and the local driver's
// TERROIR_ACCESS_JWT. Supply TERROIR_TOKEN to skip login in local or remote mode.
// The driver serves trusted local TLS and passes SSL_CERT_FILE and NODE_EXTRA_CA_CERTS.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { defaultTerraformVersion, terraformRelease } from "../../packages/domain/src/terraform.ts";

const { TERROIR_TMP, TERROIR_LANE: lane, TERROIR_ORG: org, TERROIR_TOKEN } = process.env;
const mode = process.argv[2] ?? "local";
assert(["local", "remote", "login"].includes(mode));
assert(TERROIR_TMP && lane && /^terroir-[0-9a-f-]+$/.test(lane), "Use tools/lane.ts");
const name = lane + "-" + mode;
const port = Number(process.env.TERROIR_API_PORT);
const tls = Number(process.env.TERROIR_TLS_PORT);
assert(Number.isInteger(port) && port >= 21001 && port < 22000 && tls === port + 2);
const host = `127.0.0.1:${tls}`;
const origin = `https://${host}`;
const cacheDir = join(TERROIR_TMP, "..");
const root = mkdtempSync(join(TERROIR_TMP, "cli-"));
mkdirSync(join(root, ".terraform.d"));
const utilities = { env: { PATH: process.env.PATH, HOME: root } };
const { SSL_CERT_FILE, NODE_EXTRA_CA_CERTS } = process.env;
assert(SSL_CERT_FILE && NODE_EXTRA_CA_CERTS, "Missing driver CA");
const binary = execFileSync("which", ["terraform"], utilities).toString().trim();
const env: NodeJS.ProcessEnv = {
  HOME: root,
  PATH: root,
  CHECKPOINT_DISABLE: "1",
  SSL_CERT_FILE,
  // Go bypasses proxies for loopback and fails closed elsewhere.
  HTTPS_PROXY: "http://127.0.0.1:1",
  HTTP_PROXY: "http://127.0.0.1:1",
};

const version = JSON.parse(
  execFileSync(binary, ["version", "-json"], { cwd: root, env, encoding: "utf8" }),
);
const pin = process.argv[3] ?? defaultTerraformVersion;
assert(terraformRelease(pin), "Expected an exact supported Terraform version");
assert.equal(version.terraform_version, pin);
console.log(
  "Terraform",
  version.terraform_version,
  version.platform,
  createHash("sha256").update(readFileSync(binary)).digest("hex"),
);
async function local(path: string, options: RequestInit = {}) {
  const response = await fetch(origin + path, {
    ...options,
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
  assert(
    response.ok || (path.startsWith("/oauth/authorize?") && response.status === 302),
    `${options.method ?? "GET"} ${path.split("?")[0]} returned ${response.status}`,
  );
  return response;
}

function mirror(platform: string) {
  // Only this verified release download uses the network. Clients get a filesystem mirror only.
  const hashes: Record<string, string> = {
    darwin_arm64: "b753f510f715b9c61323e8611a4982e861d4eae6bd28c93bf98f3497da974a90",
    darwin_amd64: "6c25defa2dd401c721e5794d4cf78bf090b781f28c2227c14fe6476b012edac1",
    linux_arm64: "23b63166847cc78945fba3bf539a26717fdfdcc2ead1b534d1a7e7eede573b72",
    linux_amd64: "500528eeca55de685e33b21dcf9ca36cce1f33c4be023fa0ef818eb644e4233d",
  };
  assert(hashes[platform]);
  const zip = `terraform-provider-tfe_0.84.0_${platform}.zip`;
  const cache = join(cacheDir, zip);
  if (!existsSync(cache)) {
    const url = `https://releases.hashicorp.com/terraform-provider-tfe/0.84.0/${zip}`;
    const file = join(root, zip);
    execFileSync("curl", ["-q", "-fsS", "--max-time", "60", "-o", file, url], utilities);
    renameSync(file, cache);
  }
  const bytes = readFileSync(cache);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), hashes[platform]);
  const target = join(root, "mirror", "registry.terraform.io", "hashicorp", "tfe");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, zip), bytes);
  console.log(zip, hashes[platform]);
  writeFileSync(
    join(root, ".terraformrc"),
    `provider_installation {
  filesystem_mirror { path = "${join(root, "mirror")}" }
}
`,
  );
}

function terraform(cwd: string, args: string[], input = "", expected = 0) {
  console.log("terraform", args[0], args[1]?.startsWith("-var") ? "[input]" : (args[1] ?? ""));
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      binary,
      args[0] === "state" ? args : [args[0], "-no-color", ...args.slice(1)],
      {
        cwd,
        env: { ...env, TF_DATA_DIR: cwd + "-data" },
        timeout: mode === "remote" ? 180000 : 45000,
        killSignal: "SIGKILL",
      },
      (error, out, err) => {
        if ((error ? error.code : 0) === expected) {
          resolve(expected ? out + err : out);
        } else {
          const detail = err.replace(/https?:\/\/\S+|\/signed\/\S+|tfc_\S+/g, "[redacted]");
          reject(new Error(`${args[0]} failed (${error?.signal ?? error?.code ?? 0}) ${detail}`));
        }
      },
    );
    child.stdin!.end(input);
  });
}

// With an isolated PATH the stock CLI prints the consent link without opening a browser.
async function login() {
  const jwt = process.env.TERROIR_ACCESS_JWT;
  assert(jwt, "Set TERROIR_ACCESS_JWT from the local Access fixture");
  const cli = spawn(binary, ["login", "-no-color", host], {
    cwd: root,
    env,
    timeout: 30000,
    killSignal: "SIGKILL",
  });
  const exited = once(cli, "close");
  cli.stderr.resume();
  cli.stdin.end("yes\n");
  try {
    let label: string | undefined;
    for await (const line of createInterface({ input: cli.stdout })) {
      if (!line.trim().startsWith(origin + "/oauth/authorize?")) continue;
      const authorization = new URL(line.trim());
      const redirect = authorization.searchParams.get("redirect_uri");
      assert(redirect && /^http:\/\/localhost:100(?:0\d|10)\/login$/.test(redirect));
      const path = authorization.pathname + authorization.search;
      const headers = { "Cf-Access-Jwt-Assertion": jwt, Origin: origin };
      const consent = await local(path, { headers });
      const html = await consent.text();
      label = html.match(/\bTerraform CLI · (?:[0-9A-F]{4}-){2}[0-9A-F]{4}\b/)?.[0];
      const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)?.[1];
      assert(csrf, "Missing OAuth consent form");
      assert(html.includes(`terraform login ${host}<`), "Consent must name its own host");
      const response = await local(path, {
        method: "POST",
        headers,
        body: new URLSearchParams({ csrf, decision: "allow" }),
      });
      const location = response.headers.get("location");
      assert(location?.startsWith(redirect + "?"), "Unexpected OAuth callback");
      assert.equal(new URL(location!).searchParams.get("iss"), origin, "Missing OAuth issuer");
      const callback = await fetch(location!.replace("localhost", "127.0.0.1"), {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      assert(callback.ok, "OAuth callback failed");
      break;
    }
    assert.equal((await exited)[0], 0, "terraform login failed");
    assert(label, "Missing public login label on the consent page");
    const credentials = JSON.parse(
      readFileSync(join(root, ".terraform.d/credentials.tfrc.json"), "utf8"),
    );
    const token = credentials.credentials[host].token;
    assert(typeof token === "string" && token.startsWith("tfc_u_"), "Missing user credential");
    const headers = { Authorization: "Bearer " + token };
    const account = await local("/api/v2/account/details", { headers });
    const { data } = (await account.json()) as { data: { type: string; id: string } };
    assert.equal(data.type, "users");
    const personal = await local(`/api/v2/users/${data.id}/authentication-tokens`, { headers });
    type Entry = { id: string; attributes: { description: string | null } };
    const entries = ((await personal.json()) as { data: Entry[] }).data;
    const matches = entries.filter((row) => row.attributes.description === label);
    assert(
      matches.length === 1 && /^at-[\w-]+$/.test(matches[0].id),
      "Expected one personal token ID matching the consent label",
    );
    return token;
  } finally {
    cli.kill();
  }
}

async function check() {
  const metadata = await local("/.well-known/terraform.json");
  const discovery = (await metadata.json()) as {
    "tfe.v2": string;
    "tfe.v2.2": string;
    "login.v1": { authz: string; token: string };
  };
  const endpoint = (value: string, path: string) =>
    assert(new URL(value, origin).href === origin + path, "Unexpected endpoint for " + path);
  endpoint(discovery["tfe.v2"], "/api/v2/");
  endpoint(discovery["tfe.v2.2"], "/api/v2/");
  if (mode === "login" || !TERROIR_TOKEN) {
    endpoint(discovery["login.v1"].authz, "/oauth/authorize");
    endpoint(discovery["login.v1"].token, "/oauth/token");
  }
  if (mode === "login") return login();
  assert(org && /^[\w-]+$/.test(org), "Set TERROIR_ORG");
  const token = TERROIR_TOKEN ?? (await login());
  assert(/^tfc_(u|boot)_/.test(token), "Use a disposable local user or bootstrap credential");
  Object.assign(env, { TFE_HOSTNAME: host, TFE_TOKEN: token, [`TF_TOKEN_${host}`]: token });
  mirror(version.platform);
  const admin = join(root, "admin");
  const client = join(root, "client");
  mkdirSync(admin);
  mkdirSync(client);
  copyFileSync(new URL("./directory.tf", import.meta.url), join(admin, "directory.tf"));
  writeFileSync(join(admin, "terraform.tfvars.json"), JSON.stringify({ org, name, mode, pin }));
  const provider = (...args: string[]) => terraform(admin, args);
  const cli = (...args: string[]) => terraform(client, args);
  await provider("init");
  await provider("apply", "-auto-approve");
  const id = await provider("output", "-raw", "workspace");
  assert.match(id, /^ws-[a-zA-Z0-9]{16}$/);
  const variable = await provider("output", "-raw", "variable");
  await provider("state", "rm", "tfe_variable.test");
  await provider("import", "tfe_variable.test", `${org}/${name}/${variable}`);
  await provider("apply", "-auto-approve", "-var=marker=second");
  await provider("plan", "-detailed-exitcode", "-var=marker=second");

  const workspace = "/workspaces/" + id;
  const api = (path: string, body?: unknown) =>
    local("/api/v2" + path, {
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/vnd.api+json",
      },
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    });
  type Run = { id: string; attributes: { status: string; error?: string } };
  const runs = async () => {
    const response = await api(workspace + "/runs");
    return ((await response.json()) as { data: Run[] }).data;
  };
  const catalog = (await (await api("/admin/terraform-versions")).json()) as {
    data: { attributes: { version: string; enabled: boolean } }[];
  };
  assert(catalog.data.some(({ attributes: a }) => a.enabled && a.version === pin));
  const current = (await (await api(workspace)).json()) as {
    data: { attributes: { "terraform-version": string } };
  };
  assert.equal(current.data.attributes["terraform-version"], pin);
  const configuration = `terraform {
  required_version = "= ${pin}"
  cloud {
    hostname = "${host}"
    organization = "${org}"
    workspaces { name = "${name}" }
  }
}
variable "label" { default = "${name}" }
resource "terraform_data" "fixture" { input = var.label }
output "proof" { value = terraform_data.fixture.output }
`;
  const configure = (text: string) => writeFileSync(join(client, "main.tf"), text);
  configure(configuration);
  await cli("init");
  const pull = async () => JSON.parse(await cli("state", "pull"));
  const output = () => cli("output", "-raw", "proof");
  const privateLabel = "override-" + crypto.randomUUID();
  if (mode === "local") {
    await cli("apply", "-auto-approve");
    const state = await pull();
    assert.equal(state.outputs.proof.value, name);
    assert.equal(state.resources[0].type, "terraform_data");
    state.serial++;
    state.outputs.proof.value = "pushed";
    writeFileSync(join(root, "push.json"), JSON.stringify(state));
    await cli("state", "push", join(root, "push.json"));
    assert.equal(await output(), "pushed");
    await api(workspace + "/actions/lock", { reason: "test force-unlock" });
    await cli("force-unlock", "-force", org + "/" + name);
  } else {
    const speculative = await cli("plan");
    assert(speculative.includes("terraform_data.fixture"), "Missing plan log");
    assert(
      (await runs()).some(
        (r) => r.attributes.status === "planned_and_finished" && speculative.includes(r.id),
      ),
      "Missing remote speculative run",
    );
    const plan = join(root, "parked.tfplan");
    await cli("plan", "-out=" + plan);
    const bookmark = JSON.parse(readFileSync(plan, "utf8"));
    assert.equal(bookmark.hostname, host);
    assert.match(bookmark.run_id, /^run-/);
    assert(
      (await runs()).some(
        (r) => r.id === bookmark.run_id && r.attributes.status === "planned_and_saved",
      ),
      "Expected a parked remote plan",
    );
    const display = await cli("show", plan);
    assert(display.includes("terraform_data.fixture") && display.includes("(sensitive value)"));
    assert(!display.includes(JSON.stringify(name)), "Human plan disclosed the fixture value");
    const raw = JSON.parse(await cli("show", "-json", plan));
    assert.equal(raw.resource_changes[0].change.after.input, name);
    // The CLI override protects this run. Ordinary changes must still be visible.
    mkdirSync(join(client, "child"));
    writeFileSync(
      join(client, "child/main.tf"),
      'resource "terraform_data" "worker" { count = 1 }\n',
    );
    configure(configuration + '\nmodule "app" { source = "./child" }\n');
    await cli("init");
    const applied = await terraform(client, ["apply", "-var=label=" + privateLabel], "yes\n");
    assert(applied.includes("Only 'yes' will be accepted"), "Missing interactive confirmation");
    assert(
      (await runs()).some(
        (r) =>
          applied.includes(r.id) && r.id !== bookmark.run_id && r.attributes.status === "applied",
      ),
    );
    const head = await pull();
    assert.equal(head.resources[0].type, "terraform_data");
    assert.equal(await output(), privateLabel);
    assert(
      applied.includes("Created module.app.terraform_data.worker[0]"),
      "Missing creation progress",
    );
    assert(applied.includes("Initializing modules..."), "Missing remote init details");
    assert(applied.includes("will be created"), "Missing human-readable plan");
    assert.deepEqual(applied.match(/^Plan: .*$/gm), ["Plan: 2 to add, 0 to change, 0 to destroy."]);
    assert(!applied.includes(privateLabel), "Apply logged an input override");
    const rejected = await terraform(client, ["apply", plan], "", 1);
    const parked = (await runs()).find((r) => r.id === bookmark.run_id);
    assert(
      parked && /stale|discarded/i.test(rejected + (parked.attributes.error ?? "")),
      "Expected an explicit stale-plan rejection",
    );
    if (parked.attributes.status === "planned_and_saved")
      await api("/runs/" + bookmark.run_id + "/actions/discard", {});
    const after = await pull();
    assert(
      after.lineage === head.lineage && after.serial === head.serial,
      "Stale plan changed state",
    );
    // Errors must explain a failure in a workspace that has held a secret. The
    // old override is no longer an input, but an unmarked field still holds it.
    configure(
      configuration.replace(
        "input = var.label }",
        `
  input = var.label
  lifecycle { ignore_changes = [input] }
}
resource "terraform_data" "broken" {
  lifecycle {
    precondition {
      condition     = var.label == ""
      error_message = "Refused \${urlencode(terraform_data.fixture.output)}."
    }
  }
}`,
      ),
    );
    const failed = await terraform(client, ["plan"], "", 1);
    assert(failed.includes("Refused [sensitive]."), "Missing the masked error: " + failed);
    assert(!failed.includes(privateLabel), "An error disclosed an old override");
    configure(configuration);
  }
  // The destroy has no override to mask. Terraform can still print the old
  // value through the unmarked computed output in the prior state.
  const destroyed = await cli("destroy", "-auto-approve");
  if (mode === "remote") assert(!destroyed.includes(privateLabel), "Destroy logged prior state");
  assert.equal((await pull()).resources.length, 0);
  if (mode === "local") assert.equal((await runs()).length, 0);
  await provider("destroy", "-auto-approve");
}

try {
  await check();
  console.log(mode, "passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}

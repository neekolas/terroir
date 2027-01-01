// pnpm integration node tests/cli/migration.ts
// The source is synthetic. All destination requests use the lane's Terroir instance.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { demoApis, demoInventory } from "../../apps/cli/src/migrate/demo.ts";
import { generate } from "../../apps/cli/src/migrate/generate.ts";
import { api } from "../../apps/cli/src/migrate/source.ts";
import { transfer, type Receipt } from "../../apps/cli/src/migrate/transfer.ts";
import { defaultTerraformVersion } from "../../packages/domain/src/terraform.ts";

const {
  TERROIR_TOKEN: token,
  TERROIR_ORG: org,
  TERROIR_TMP: tmp,
  TERROIR_LANE: lane,
  SSL_CERT_FILE,
  NODE_EXTRA_CA_CERTS,
} = process.env;
const port = Number(process.env.TERROIR_API_PORT);
assert(tmp && lane && /^terroir-[0-9a-f-]+$/.test(lane), "Use pnpm integration");
assert(Number.isInteger(port) && port >= 21001 && port < 22000);
assert.equal(Number(process.env.TERROIR_TLS_PORT), port + 2);
const host = "127.0.0.1:" + (port + 2);
const origin = "https://" + host;
assert.equal(process.env.APP_ORIGIN, origin);
assert(
  token && token.startsWith("tfc_u_") && org === "terroir" && SSL_CERT_FILE && NODE_EXTRA_CA_CERTS,
);

const root = mkdtempSync(join(tmp, "migration-"));
const utilities = { env: { PATH: process.env.PATH, HOME: root } };
const binary = execFileSync("which", ["terraform"], utilities).toString().trim();
const env = {
  HOME: root,
  PATH: root,
  CHECKPOINT_DISABLE: "1",
  SSL_CERT_FILE,
  HTTPS_PROXY: "http://127.0.0.1:1",
  HTTP_PROXY: "http://127.0.0.1:1",
  TFE_HOSTNAME: host,
  TFE_TOKEN: token,
};
function terraform(...args: string[]) {
  const flags = args[0] === "version" ? args : [args[0], "-no-color", ...args.slice(1)];
  const result = spawnSync(binary, flags, {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 60000,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) {
    const detail = result.stderr?.replace(/https?:\/\/\S+|\/signed\/\S+|tfc_\S+/g, "[redacted]");
    throw new Error(`terraform ${args[0]} failed (${result.status ?? result.signal}) ${detail}`);
  }
  return result.stdout;
}

const cli = JSON.parse(terraform("version", "-json"));
assert.equal(cli.terraform_version, defaultTerraformVersion);
assert.match(cli.platform, /^(darwin|linux)_(arm64|amd64)$/);

// Use the same archive cache as tests/cli/check.ts. Only the pinned release
// download can leave loopback, and it never receives the local owner token.
const lock = readFileSync(
  new URL("../../infra/bootstrap/.terraform.lock.hcl", import.meta.url),
  "utf8",
).match(/^provider "registry\.terraform\.io\/hashicorp\/tfe" \{[^}]+\}/m)?.[0];
assert(lock && /version\s+= "0\.84\.0"/.test(lock));
const zip = `terraform-provider-tfe_0.84.0_${cli.platform}.zip`;
const cache = join(tmp, "..", zip);
const archive = existsSync(cache) ? cache : join(root, zip);
if (archive !== cache) {
  const url = "https://releases.hashicorp.com/terraform-provider-tfe/0.84.0/" + zip;
  execFileSync("curl", ["-q", "-fsS", "--max-time", "60", "-o", archive, url], utilities);
}
const bytes = readFileSync(archive);
const digest = createHash("sha256").update(bytes).digest("hex");
assert(lock.includes(`"zh:${digest}"`), "Unexpected TFE provider archive");
if (archive !== cache) renameSync(archive, cache);
const mirror = join(root, "mirror");
const directory = join(mirror, "registry.terraform.io", "hashicorp", "tfe");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, zip), bytes);
writeFileSync(join(root, ".terraform.lock.hcl"), lock + "\n");
writeFileSync(
  join(root, ".terraformrc"),
  `provider_installation {
  filesystem_mirror { path = ${JSON.stringify(mirror)} }
}
`,
);

const data = demoInventory();
const workspace = data.workspaces.find((w) => w.name === "api-dev");
assert(workspace?.stateId);
const selection = {
  projects: data.projects.filter((p) => p.id === workspace.projectId),
  teams: data.teams.slice(0, 1),
  workspaces: [workspace],
  warnings: [],
};
writeFileSync(
  join(root, "main.tf"),
  `terraform {
  required_providers {
    tfe = { source = "hashicorp/tfe", version = "= 0.84.0" }
  }
}

import {
  to = tfe_organization.this
  id = "${org}"
}

resource "tfe_organization" "this" {
  name  = "${org}"
  email = "owner@localhost.test"
  lifecycle {
    prevent_destroy = true
    ignore_changes = all
  }
}
`,
);
writeFileSync(join(root, "migration.tf"), generate(selection, "imported"));
terraform("init", "-input=false", "-lockfile=readonly");
terraform("apply", "-auto-approve", "-input=false");
terraform("plan", "-input=false", "-detailed-exitcode");
const mapping: Record<string, string> = JSON.parse(
  terraform("output", "-json", "imported_workspace_ids"),
);
assert.deepEqual(Object.keys(mapping), [workspace.id]);
const id = mapping[workspace.id];
assert.match(id, /^ws-[a-zA-Z0-9]{16}$/);
const target = { id, name: workspace.name };
const { source } = demoApis(data);
const destination = api({ origin, org, token });
const path = "/workspaces/" + id;
const created = await destination.get(path);
assert(created);
assert.equal(created.attributes["iac-managed"], true);
assert.equal(created.attributes["working-directory"], workspace.directory);
assert.equal(created.attributes["execution-mode"], workspace.mode);
assert.equal(created.attributes["auto-apply"], false);
assert.equal(created.attributes["global-remote-state"], false);
assert.equal(created.attributes["project-remote-state"], false);
const project = await destination.get("/projects/" + created.relationships?.project?.data?.id);
assert.equal(project?.attributes.name, selection.projects[0].name);
const teams = await destination.list("/organizations/" + org + "/teams");
assert(teams.some((t) => t.attributes.name === selection.teams[0].name));
assert.equal(await destination.get(path + "/current-state-version"), null);

// Lose the response after the real PUT succeeds. A retry must prove the
// recorded version committed, without creating a second version.
let saved: Receipt | undefined;
const record = (r: Receipt) => {
  saved = structuredClone(r);
};
// TERROIR_TEST_MAX_BODY_BYTES=134217728 pnpm integration node tests/cli/migration.ts --large
const large = process.argv.includes("--large");
const limit = (large ? 128 : 1) * 1024 * 1024;
if (large) {
  const head = await source.get("/workspaces/" + workspace.id + "/current-state-version");
  assert(head);
  const original = await source.download(
    String(head.attributes["hosted-state-download-url"]),
    limit,
  );
  const state = JSON.parse(Buffer.from(original).toString());
  // Two 48 MiB resource attributes. Outputs stay small as in a typical large state.
  const attrs = state.resources[0].instances[0].attributes;
  attrs.input.value = attrs.output.value = "x".repeat(48 * 1024 * 1024);
  const raw = Buffer.from(JSON.stringify(state));
  workspace.bytes = raw.length;
  Object.assign(head.attributes, {
    size: raw.length,
    md5: createHash("md5").update(raw).digest("hex"),
    sha256: createHash("sha256").update(raw).digest("hex"),
  });
  source.download = async () => raw;
}
let uploads = 0;
const interrupted = {
  ...destination,
  async upload(url: string, raw: Uint8Array) {
    await destination.upload(url, raw);
    uploads++;
    throw new Error("Simulated lost upload response");
  },
};
await assert.rejects(
  transfer(source, interrupted, workspace, target, undefined, record, limit),
  /Transfer interrupted/,
);
assert.equal(uploads, 1);
assert.equal(saved?.stage, "uploading");
const ticketId = saved?.targetStateId;
assert(ticketId);
assert.equal((await destination.get(path))?.attributes.locked, true);
const receipt = await transfer(source, destination, workspace, target, saved, record, limit);
assert.equal(receipt.stage, "verified");
assert.equal(receipt.bytes, workspace.bytes);
assert.equal(receipt.sourceStateId, workspace.stateId);
assert.equal(receipt.targetStateId, ticketId);
assert.deepEqual(
  await transfer(source, destination, workspace, target, receipt, record, limit),
  receipt,
);
assert.equal((await source.get("/workspaces/" + workspace.id))?.attributes.locked, true);
assert.equal((await destination.get(path))?.attributes.locked, false);
const history = await destination.list(path + "/state-versions");
assert.deepEqual(
  history.map((s) => s.id),
  [receipt.targetStateId],
);
assert.equal(history[0].attributes.serial, workspace.serial);
assert.equal(history[0].attributes.sha256, receipt.sha256);
const outputs = await destination.list(path + "/current-state-version-outputs");
assert.equal(
  outputs.find((o) => o.attributes.name === "deployment")?.attributes.value,
  workspace.name,
);
console.log("Verified migration, interrupted upload recovery and replay", {
  mapping,
  bytes: receipt.bytes,
  sha256: receipt.sha256,
});

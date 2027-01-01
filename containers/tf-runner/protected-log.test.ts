import * as fc from "fast-check";
import { expect, it } from "vitest";
import { ProtectedLog } from "./src/protected-log.ts";

it("hides protected details after a wrong Terraform or JSON UI version, even if a valid header follows", async () => {
  const header = (terraform: string, ui: string) =>
    JSON.stringify({ "@module": "terraform.ui", type: "version", terraform, ui }) + "\n";
  const valid = header("1.14.9", "1.2");
  for (const wrong of [header("1.15.9", "1.3"), header("1.15.9", "1.2"), header("1.14.9", "1.3")]) {
    const log = new ProtectedLog("plan", "1.14.9");
    log.write(wrong + valid);
    log.stderr("private detail");
    expect(await log.details([])).not.toContain("private detail");
  }
});

it("accepts the Terraform 1.14.9 HTTP backend notice but hides other plain init output", async () => {
  const log = new ProtectedLog("init", "1.14.9");
  log.write(
    '{"@module":"terraform.ui","type":"version","terraform":"1.14.9","ui":"1.2"}\n' +
      'Successfully configured the backend "http"! Terraform will automatically\n' +
      "use this backend unless the backend configuration changes.\n",
  );
  log.stderr("init detail");
  expect(await log.details([])).toContain("init detail");
  log.write("use this backend unless the backend configuration changes. extra\n");
  expect(await log.details([])).not.toContain("init detail");
});

// Terraform 1.17.3 repeats a for_each key in the message, address and resource.
// The runner must keep the action and discard the key for every pipe boundary.
it("shows update progress without exposing a for_each key across split events", () => {
  const event = (fields: object) => JSON.stringify({ "@module": "terraform.ui", ...fields }) + "\n";
  const version = event({ type: "version", terraform: "1.17.3", ui: "1.3" });
  return fc.assert(
    fc.property(fc.string(), fc.integer({ min: 1, max: 128 }), (value, width) => {
      const key = "private_" + value;
      const addr = "terraform_data.one[" + JSON.stringify(key) + "]";
      const resource = {
        addr,
        resource: addr,
        module: "",
        resource_type: "terraform_data",
        resource_name: "one",
        resource_key: key,
      };
      const wire =
        version +
        event({
          type: "planned_change",
          "@message": addr + ": Plan to update",
          change: { resource, action: "update" },
        });
      const log = new ProtectedLog("plan");
      let text = "";
      for (let i = 0; i < wire.length; i += width) text += log.write(wire.slice(i, i + width));
      expect(text).toBe("Plan to update terraform_data.one[…].\n");
      expect(text).not.toContain("private_");
    }),
  );
});

it("shows module names and count indices live, then masks details with secrets from the finished apply", async () => {
  const event = (fields: object) => JSON.stringify({ "@module": "terraform.ui", ...fields }) + "\n";
  const module = 'module.apps["private-team"].module.api[1]';
  const resource = {
    module,
    addr: module + ".terraform_data.host[0]",
    resource: "terraform_data.host[0]",
    resource_type: "terraform_data",
    resource_name: "host",
    resource_key: 0,
  };
  const hook = { resource, action: "create" };
  const log = new ProtectedLog("apply");
  const address = "module.apps[…].module.api[1].terraform_data.host[0]";
  log.write(event({ type: "version", terraform: "1.17.3", ui: "1.3" }));
  expect(log.write(event({ type: "apply_start", hook }))).toContain("Creating " + address);
  const progress = log.write(
    event({ type: "apply_progress", hook: { ...hook, elapsed_seconds: 2 } }),
  );
  expect(progress).toContain("Still creating " + address + " after 2s");
  const wire =
    event({
      type: "provision_progress",
      hook: { ...hook, output: "connected to example using private-token" },
    }) +
    event({
      type: "apply_complete",
      hook: { ...hook, id_key: "id", id_value: "host-123", elapsed_seconds: 4 },
    }) +
    event({
      type: "diagnostic",
      "@level": "warn",
      diagnostic: { summary: "Retrying", detail: "token=private-token" },
    }) +
    event({
      type: "outputs",
      outputs: {
        url: { sensitive: false, value: "https://example.org" },
        key: { sensitive: true, value: "never-print" },
      },
    });
  const live = log.write(wire);
  expect(live).toContain("Created " + address + " after 4s");
  expect(live).not.toMatch(/private-|never-print|connected|host-123/);
  log.stderr("provider: private-");
  log.stderr("token\n");
  const details = await log.details([{ value: "private-token", hcl: false }]);
  expect(details).toContain("connected to example using [sensitive]");
  expect(details).toContain("Warning: Retrying");
  expect(details).toContain("provider: [sensitive]");
  expect(details).toContain("host-123");
  expect(details).toContain("https://example.org");
  expect(details).not.toMatch(/private-|never-print/);
});

it("preserves exact output numbers and excludes unverified counts from masked text", async () => {
  const version = '{"@module":"terraform.ui","type":"version","terraform":"1.17.3","ui":"1.3"}\n';
  const apply = new ProtectedLog("apply");
  apply.write(
    version +
      '{"@module":"terraform.ui","type":"outputs","outputs":{"large":{"sensitive":false,"value":[9007199254740993]}}}\n',
  );
  expect(await apply.details([])).toContain("[9007199254740993]");
  const log = new ProtectedLog("plan");
  log.write(version);
  const detail = await log.details(
    [{ value: "1", hcl: true }],
    "  + replicas = 1\nPlan: 1 to add, 0 to change, 0 to destroy.\n",
  );
  expect(detail).toContain("replicas = [sensitive]");
  expect(detail).not.toContain("Plan:");
});

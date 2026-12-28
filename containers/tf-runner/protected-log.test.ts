import * as fc from "fast-check";
import { expect, it } from "vitest";
import { ProtectedLog } from "./src/protected-log.ts";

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
  const wire =
    event({ type: "version", terraform: "1.17.3", ui: "1.3" }) +
    event({ type: "apply_start", hook }) +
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
  const log = new ProtectedLog("apply");
  const live = log.write(wire);
  const address = "module.apps[…].module.api[1].terraform_data.host[0]";
  expect(live).toContain("Creating " + address);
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

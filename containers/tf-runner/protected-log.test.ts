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
      expect(text.match(/\bupdate\b/gi)).toHaveLength(1);
      expect(text).not.toContain("private_");
    }),
  );
});

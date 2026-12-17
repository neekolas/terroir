import { expect, test } from "vitest";
import * as fc from "fast-check";
import { commands, lifecycle, type Evidence } from "./lifecycle.ts";

// Bootstrap owner. A stale operator backup can retain a valid-looking boot
// token while only some evidence of the interrupted migration survives.
test("any surviving migration evidence permanently closes day-zero writes", async () => {
  const local: Evidence = {
    config: "local",
    backend: "local",
    bindings: true,
    seeding: false,
    seeded: true,
    deploying: false,
    deployed: true,
    domain: true,
    organization: false,
    applied: false,
    usableBoot: true,
    revoked: false,
    archived: false,
    backup: false,
    migrated: false,
  };
  expect(commands(lifecycle(local))).toContain("org");
  const cloud = {
    config: "cloud",
    backend: "cloud",
    archived: true,
    backup: true,
    migrated: true,
  } as const;
  const managed = { ...local, ...cloud, applied: true };
  expect(commands(lifecycle(managed))).toContain("release");
  expect(commands(lifecycle({ ...managed, applied: false }))).toEqual([]);
  const retired = { ...managed, backup: false };
  expect(commands(lifecycle(retired))).toEqual(["release", "gateway", "probe"]);
  const remnants = fc.subarray(Object.keys(cloud) as (keyof typeof cloud)[], { minLength: 1 });
  const stale = fc.record({
    seeded: fc.boolean(),
    deployed: fc.boolean(),
    domain: fc.boolean(),
    organization: fc.boolean(),
    applied: fc.boolean(),
    revoked: fc.boolean(),
    usableBoot: fc.boolean(),
  });
  await fc.assert(
    fc.property(stale, remnants, (prior, files) => {
      const evidence = { ...local, ...prior };
      for (const key of files) Object.assign(evidence, { [key]: cloud[key] });
      const allowed = commands(lifecycle(evidence));
      for (const command of allowed) {
        expect(["release", "gateway", "verify", "probe"]).toContain(command);
        expect(evidence.applied).toBe(true);
        if (command === "verify") expect(evidence.backup).toBe(true);
        if (command === "release" || command === "gateway") {
          expect(evidence).toMatchObject({
            config: "cloud",
            backend: "cloud",
            archived: true,
            seeded: true,
            migrated: true,
          });
        }
      }
    }),
    { seed: 20261216, numRuns: 500 },
  );
});

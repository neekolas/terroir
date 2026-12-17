import { test, expect } from "vitest";
import * as fc from "fast-check";
import { evaluateGitHubOidcTrust, type Policy } from "./index";

test("a narrower GitHub rule sets the ceiling before the requested permission is considered", async () => {
  const target = { id: "ws-production", project_id: "prj-infra", bootstrap: 0 };
  const claims = {
    repository: "example/infra",
    repository_id: "42",
    repository_owner_id: "18",
    workflow_ref: "example/infra/.github/workflows/main.yml@refs/heads/main",
    ref: "refs/heads/main",
    event_name: "push",
    sub: "repo:example/infra:ref:refs/heads/main",
  };
  const project: Policy = {
    id: "project",
    revision: "1",
    name: "deploy",
    workspace_id: null,
    project_id: target.project_id,
    enabled: true,
    repository_pattern: claims.repository,
    repository_id: claims.repository_id,
    repository_owner_id: claims.repository_owner_id,
    events: ["push"],
    workflow_ref_pattern: claims.workflow_ref,
    ref_pattern: claims.ref,
    environment: null,
    max_permission: "apply",
    token_ttl_seconds: 900,
  };
  await fc.assert(
    fc.property(
      fc.boolean(),
      fc.constantFrom("read" as const, "queue" as const, "plan" as const),
      fc.integer({ min: 60, max: 900 }),
      fc.boolean(),
      (reverse, ceiling, ttl, conflict) => {
        const scope = {
          ...project,
          id: "narrow",
          workspace_id: target.id,
          max_permission: ceiling,
          token_ttl_seconds: ttl,
        };
        const rules = [project, scope];
        if (conflict) rules.push({ ...scope, id: "conflicting", max_permission: "apply" });
        if (reverse) rules.reverse();
        const apply = evaluateGitHubOidcTrust(rules, target, claims, "apply", 900);
        expect(apply.matched).toBe(false);
        const allowed = evaluateGitHubOidcTrust(rules, target, claims, ceiling, 900);
        expect(allowed.matched).toBe(!conflict);
        if (allowed.matched) expect(allowed.effective_ttl_seconds).toBe(ttl);
      },
    ),
    { seed: 831 },
  );
});

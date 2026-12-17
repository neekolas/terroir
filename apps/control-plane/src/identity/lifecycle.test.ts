import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { expect, test } from "vitest";
import {
  activeUserQuery,
  authorizeCode,
  consumeCode,
  inviteMember,
  issueToken,
  liveToken,
  removeMember,
  updateTeam,
} from "./lifecycle";

function directory() {
  const db = new DatabaseSync(":memory:");
  for (const migration of ["0002_identity", "0008_identity_roles"])
    db.exec(
      readFileSync(new URL("../../migrations/" + migration + ".sql", import.meta.url), "utf8"),
    );
  return db;
}

test("two team editors never overwrite the other's permission change or rename", async () => {
  const command = fc.record({
    editor: fc.integer({ min: 0, max: 1 }),
    rename: fc.boolean(),
    reload: fc.boolean(),
  });
  await fc.assert(
    fc.property(fc.array(command, { minLength: 1, maxLength: 15 }), (commands) => {
      const db = directory();
      try {
        const permissions = (allowed: boolean) =>
          JSON.stringify({ "organization-access": { "manage-workspaces": allowed } });
        db.prepare("INSERT INTO teams(id,name,attributes) VALUES('t','start',?)").run(
          permissions(true),
        );
        const read = () => db.prepare("SELECT name,attributes FROM teams WHERE id='t'").get()!;
        const views = [read(), read()];
        for (const [i, { editor, rename, reload }] of commands.entries()) {
          const prior = read();
          const base = reload ? prior : views[editor];
          const name = rename ? "name" + i : base.name;
          const attrs = rename ? base.attributes : permissions(i % 2 !== 0);
          const saved = db.prepare(updateTeam).get(name, attrs, "t", base.name, base.attributes);
          if (base.name === prior.name && base.attributes === prior.attributes)
            expect(saved).toBeDefined();
          expect(read()).toEqual({
            name: saved && rename ? name : prior.name,
            attributes: saved && !rename ? attrs : prior.attributes,
          });
          views[editor] = read();
        }
      } finally {
        db.close();
      }
    }),
    { seed: 726, numRuns: 40 },
  );
});

test("only a live, unused CLI grant can mint, and a removed user stays revoked after re-invite", async () => {
  const action = fc.constantFrom("redeem", "expire-code", "expire-token", "bad-verifier", "remove");
  await fc.assert(
    fc.property(fc.array(action, { maxLength: 6 }), (actions) => {
      const db = directory();
      try {
        db.exec("INSERT INTO users(id,email,subject) VALUES('u','a@example.test','sub')");
        db.prepare(authorizeCode).run("code", "challenge", "callback", "u");
        let state: "pending" | "issued" | "invalid" = "pending";
        for (const [i, event] of [...actions, "redeem", "redeem"].entries()) {
          if (event === "remove") {
            for (const sql of removeMember) db.prepare(sql).run("u");
            db.prepare(inviteMember).run("new", "a@example.test");
            expect(db.prepare(activeUserQuery).get("u")).toBeUndefined();
            expect(db.prepare(activeUserQuery).get("new")).toBeDefined();
            state = "invalid";
          } else if (event === "expire-token") {
            db.exec("UPDATE api_tokens SET expires=0");
            if (state === "issued") state = "invalid";
          } else if (event === "expire-code" || event === "bad-verifier") {
            if (event === "expire-code") db.exec("UPDATE oauth_authorization_codes SET expires=0");
            else db.prepare(consumeCode).run("code");
            if (state === "pending") state = "invalid";
          } else {
            const token = "token" + i;
            const minted = db
              .prepare(issueToken.oauth)
              .get(token, token, "user", "u", null, "CLI", "{}", "u", "code", "u");
            db.prepare(consumeCode).run("code");
            expect(!!minted).toBe(state === "pending");
            if (minted) state = "issued";
          }
          const live = db
            .prepare("SELECT id FROM api_tokens")
            .all()
            .filter((row) => db.prepare(liveToken).get(row.id));
          expect(live).toHaveLength(state === "issued" ? 1 : 0);
        }
      } finally {
        db.close();
      }
    }),
    { seed: 726, numRuns: 40 },
  );
});

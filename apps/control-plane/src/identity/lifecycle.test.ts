import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as fc from "fast-check";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { directorySchema } from "../../../../tests/d1";
import type { AppEnv, Env } from "../platform";
import {
  activeUserQuery,
  authorizeCode,
  inviteMember,
  liveToken,
  removeMember,
  updateTeam,
} from "./lifecycle";
import { registerOAuth } from "./oauth";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));

function directory() {
  const db = new DatabaseSync(":memory:");
  db.exec(directorySchema);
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

// Bind the real token endpoint to SQLite. Only the handler chooses which
// statements to execute, in particular whether and when to consume the code.
const cli = new Hono<AppEnv>();
registerOAuth(cli);
const verifier = "v".repeat(43);
function login(db: DatabaseSync, redirect = "http://localhost:10000/login") {
  const session = {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        bind: (...args: SQLInputValue[]) => ({
          first: () => stmt.get(...args) ?? null,
          run: () => ({ results: stmt.all(...args) }),
        }),
      };
    },
    batch(statements: { run(): unknown }[]) {
      db.exec("BEGIN");
      try {
        const results = statements.map((s) => s.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const env = {
    OWNER_EMAIL: "owner@example.test",
    DB: { withSession: () => session },
    AUDIT: { getByName: () => ({ begin() {}, finish() {}, recordRepeated() {} }) },
    TOKEN_LIMIT: { limit: async () => ({ success: true }) },
    ORG_HUB: { getByName: () => ({ notify() {} }) },
  } as unknown as Env;
  db.prepare(authorizeCode).run(
    createHash("sha256").update("code").digest("hex"),
    createHash("sha256").update(verifier).digest("base64url"),
    redirect,
    "u",
  );
  return (value: string) =>
    cli.request(
      "/oauth/token",
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: "terraform-cli",
          grant_type: "authorization_code",
          code: "code",
          redirect_uri: redirect,
          code_verifier: value,
        }),
      },
      env,
    );
}

test("only a live, unused CLI grant can mint, and a removed user stays revoked after re-invite", async () => {
  const action = fc.constantFrom("redeem", "expire-code", "expire-token", "bad-verifier", "remove");
  await fc.assert(
    fc.asyncProperty(fc.array(action, { maxLength: 6 }), async (actions) => {
      const db = directory();
      try {
        db.exec("INSERT INTO users(id,email,subject) VALUES('u','a@example.test','sub')");
        const redeem = login(db);
        let state: "pending" | "issued" | "invalid" = "pending";
        for (const event of [...actions, "redeem", "redeem"]) {
          if (event === "remove") {
            for (const sql of removeMember) db.prepare(sql).run("u");
            db.prepare(inviteMember).run("new", "a@example.test", 0);
            expect(db.prepare(activeUserQuery).get("u")).toBeUndefined();
            expect(db.prepare(activeUserQuery).get("new")).toBeDefined();
            state = "invalid";
          } else if (event === "expire-token") {
            db.exec("UPDATE api_tokens SET expires=0");
            if (state === "issued") state = "invalid";
          } else if (event === "expire-code") {
            db.exec("UPDATE oauth_authorization_codes SET expires=0");
            if (state === "pending") state = "invalid";
          } else {
            const ok: boolean = state === "pending" && event === "redeem";
            const response = await redeem(event === "bad-verifier" ? "x".repeat(43) : verifier);
            expect(response.status).toBe(ok ? 200 : 400);
            expect(await response.json()).toEqual(
              ok
                ? { access_token: expect.stringMatching(/^tfc_u_/), token_type: "bearer" }
                : { error: "invalid_grant" },
            );
            if (state === "pending") state = ok ? "issued" : "invalid";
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
    {
      seed: 726,
      numRuns: 40,
      examples: [[[]], [["bad-verifier"]], [["expire-code"]], [["redeem", "remove"]]],
    },
  );
});

test("Terroir login issues an owner session for one hour without token management", async () => {
  const db = directory();
  try {
    db.exec("INSERT INTO users(id,email,subject) VALUES ('u','owner@example.test','owner')");
    const redeem = login(db, "http://127.0.0.1:10010/install");
    expect((await redeem(verifier)).status).toBe(200);
    const token = db.prepare("SELECT expires-created AS ttl,metadata FROM api_tokens").get()!;
    expect(Number(token.ttl)).toBeGreaterThan(3590);
    expect(Number(token.ttl)).toBeLessThanOrEqual(3600);
    expect(JSON.parse(String(token.metadata))).toEqual({ tokens: false });
  } finally {
    db.close();
  }
});

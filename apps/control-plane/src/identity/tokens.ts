import { fail, json, type App, type Ctx, type Principal } from "../platform";
import { body, checkOrg, list, now, object, string } from "./common";
import { newToken, revalidate, type Token } from "./credentials";
import { requirePermission } from "./authorization";

export function userResource(p: Principal) {
  return {
    type: "users",
    id: p.id,
    attributes: {
      username: p.name,
      email: p.email,
      owner: p.owner,
      "org-role": p.orgRole,
      "is-service-account": p.kind !== "user",
    },
  };
}
const date = (timestamp: number | null) =>
  timestamp ? new Date(timestamp * 1000).toISOString() : null;
function resource(t: Token, raw?: string) {
  return {
    type: "authentication-tokens",
    id: t.id,
    attributes: {
      description: t.description,
      "created-at": date(t.created),
      "last-used-at": date(t.last_used),
      "expired-at": date(t.expires),
      token: raw,
    },
    relationships: t.kind === "team" ? { team: { data: { type: "teams", id: t.subject } } } : {},
  };
}
async function authorize(c: Ctx, kind: string, subject: string) {
  const p = c.var.principal;
  if (kind === "user") {
    if (!(await revalidate(c.env, p))) fail(403, "Session is no longer active");
    if (p.kind === "user" && p.id === subject && (!p.tokenId || c.req.method !== "POST")) return;
    if (p.kind === "user" && p.owner && c.req.method === "DELETE") return;
    fail(403, "Manage your own tokens from a browser session");
  }
  if (!["team", "organization"].includes(kind)) fail(403, "Token is not user-managed");
  if (c.req.method === "GET" && p.kind === "management") return;
  await requirePermission(c, "tokens");
}
async function create(
  c: Ctx,
  kind: "user" | "team" | "organization",
  subject: string,
  single: boolean,
  text: string,
) {
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    fail(400, "Invalid JSON");
  }
  const attrs = object(object(object(data).data ?? {}).attributes ?? {});
  const description = single ? null : string(attrs.description);
  const expiry = attrs["expired-at"]
    ? Math.floor(Date.parse(string(attrs["expired-at"])) / 1000)
    : kind === "user"
      ? now() + 90 * 86400
      : null;
  if (
    expiry !== null &&
    (!Number.isSafeInteger(expiry) ||
      expiry <= now() ||
      (kind === "user" && expiry > now() + 90 * 86400))
  )
    fail(422, "Invalid expiration date");
  const session = c.var.db;
  const issued = await newToken(session, kind, subject, expiry, description, {
    tokens: kind === "user" && c.var.principal.owner && attrs["manage-tokens"] === true,
  });
  const statements = single
    ? [
        session
          .prepare("DELETE FROM api_tokens WHERE kind=? AND subject=? AND description IS NULL")
          .bind(kind, subject),
      ]
    : [];
  statements.push(issued.insert);
  let records;
  try {
    records = await session.batch<Token>(statements);
  } catch (e) {
    if (String(e).includes("UNIQUE constraint failed"))
      fail(422, "Token description already exists");
    throw e;
  }
  const created = records.at(-1)!.results[0];
  if (!created) fail(409, "The token recipient is no longer active.");
  const response = json(resource(created, issued.token), 201);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
async function tokenEndpoint(c: Ctx, kind: "user" | "team" | "organization", single: boolean) {
  const subject = c.req.param("subject") ?? c.env.ORG_NAME;
  if (kind === "organization") checkOrg(c);
  const text = c.req.method === "POST" ? await body(c) : "";
  await authorize(c, kind, subject);
  if (
    kind === "team" &&
    !(await c.var.db.prepare("SELECT 1 FROM teams WHERE id=?").bind(subject).first())
  )
    fail(404, "Team not found");
  if (c.req.method === "POST") return create(c, kind, subject, single, text);
  const { results } = await c.var.db
    .prepare(
      "SELECT * FROM api_tokens WHERE kind=? AND subject=? AND (?=0 OR description IS NULL) ORDER BY created DESC,id",
    )
    .bind(kind, subject, Number(single))
    .all<Token>();
  if (!single)
    return list(
      c,
      results.map((t) => resource(t)),
    );
  if (!results.length) fail(404, "Token not found");
  return tokenDetail(c, results[0]);
}
async function tokenDetail(c: Ctx, t: Token) {
  await authorize(c, t.kind, t.subject);
  if (c.req.method === "DELETE") {
    await c.var.db.prepare("DELETE FROM api_tokens WHERE id=?").bind(t.id).run();
    return c.body(null, 204);
  }
  return json(resource(t));
}
export function registerTokens(app: App) {
  app.get("/api/v2/account/details", (c) => json(userResource(c.var.principal)));
  for (const [path, kind, single] of [
    ["/api/v2/organizations/:org/authentication-token", "organization", true],
    ["/api/v2/teams/:subject/authentication-token", "team", true],
    ["/api/v2/teams/:subject/authentication-tokens", "team", false],
    ["/api/v2/users/:subject/authentication-tokens", "user", false],
  ] as const)
    app.on(single ? ["GET", "POST", "DELETE"] : ["GET", "POST"], path, (c) =>
      tokenEndpoint(c, kind, single),
    );
  app.get("/api/v2/organizations/:org/team-tokens", async (c) => {
    checkOrg(c);
    await authorize(c, "team", "");
    const { results } = await c.var.db
      .prepare(`SELECT a.* FROM api_tokens a JOIN teams t ON t.id=a.subject
   WHERE a.kind='team' AND instr(lower(t.name),lower(?))>0 ORDER BY t.name,a.id`)
      .bind(c.req.query("q") ?? "")
      .all<Token>();
    return list(
      c,
      results.map((t) => resource(t)),
    );
  });
  app.on(["GET", "DELETE"], "/api/v2/authentication-tokens/:id", async (c) => {
    const token = await c.var.db
      .prepare("SELECT * FROM api_tokens WHERE id=?")
      .bind(c.req.param("id"))
      .first<Token>();
    if (!token) fail(404, "Token not found");
    return tokenDetail(c, token);
  });
  for (const path of ["/api/v1/admin/bootstrap/revoke", "/api/internal/bootstrap/revoke"]) {
    app.post(path, async (c) => {
      await requirePermission(c, "owner");
      if (c.env.BOOTSTRAP_TOKEN_HASH)
        await c.var.db
          .prepare("INSERT OR IGNORE INTO bootstrap_revocations(hash) VALUES(?)")
          .bind(c.env.BOOTSTRAP_TOKEN_HASH)
          .run();
      return c.body(null, 204);
    });
  }
}

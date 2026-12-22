import { mediaType } from "@terroir-infra/tfe-protocol";
import { fail, json, type App, type Ctx, type Principal } from "../platform";
import { body, checkOrg, list, now, object, string } from "./common";
import { activeUser, newToken, revalidate, type Token } from "./credentials";
import { requirePermission } from "./authorization";

// A bearer token alone cannot fetch static assets behind Access.
const avatarUrl =
  "data:image/svg+xml," +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <circle cx="16" cy="16" r="16" fill="#0e0e11"/>
    <circle cx="16" cy="12" r="5" fill="#48e3b0"/>
    <path d="M6 26a10 7 0 0 1 20 0Z" fill="#48e3b0"/>
  </svg>`);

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
      "avatar-url": avatarUrl,
      // Terroir has no local second factor. Access handles sign-in separately.
      "two-factor": { enabled: false, verified: false },
      permissions: {
        "can-create-organizations": false,
        "can-change-email": false,
        "can-change-username": false,
        "can-manage-user-tokens": p.kind === "user" && !p.tokenId,
        "can-view2fa-settings": false,
        "can-manage-hcp-account": false,
      },
    },
  };
}
type TokenKind = "team" | "organization" | "user";
type TokenInfo = Omit<Token, "hash">;
const inventory = `SELECT a.id,a.kind,a.subject,a.created,a.last_used,a.expires,a.description,a.metadata
  FROM api_tokens a`;
// The team uniqueness index treats NULL and '' as equal. Reserve a value
// rejected by string() so go-tfe's explicit "" can coexist with the singleton.
const emptyTeamDescription = "\n";

const date = (timestamp: number | null) =>
  timestamp === null ? null : new Date(timestamp * 1000).toISOString();
function resource(t: TokenInfo, raw?: string) {
  const creator = t.kind === "user" ? t.subject : JSON.parse(t.metadata).createdBy;
  return {
    type: "authentication-tokens",
    id: t.id,
    attributes: {
      description: t.description === emptyTeamDescription ? "" : t.description,
      "created-at": date(t.created),
      "last-used-at": date(t.last_used),
      "expired-at": date(t.expires),
      token: raw,
    },
    relationships: {
      "created-by": { data: creator ? { type: "users", id: creator } : null },
      team: t.kind === "team" ? { data: { type: "teams", id: t.subject } } : undefined,
    },
  };
}
// Access cannot end a token, and the owner cannot be removed as a member. Let a
// signed-in admin list and revoke, so that access can end without the owner.
async function adminMayRevoke(c: Ctx, kind: Token["kind"], subject: string) {
  if (c.req.method === "POST") return false;
  const p = await revalidate(c.env, c.var.principal);
  if (p?.kind !== "user" || p.tokenId || p.orgRole !== "admin") return false;
  return kind !== "user" || !!(await activeUser(c.env, subject))?.owner;
}
async function authorize(c: Ctx, kind: Token["kind"], subject: string) {
  if (kind === "user") {
    const p = await revalidate(c.env, c.var.principal);
    if (!p) fail(403, "Session is no longer active");
    if (p.kind === "user" && p.id === subject && (!p.tokenId || c.req.method !== "POST")) return;
    if (p.kind === "user" && p.owner && c.req.method === "DELETE") return;
    if (await adminMayRevoke(c, kind, subject)) return;
    fail(403, "Manage your own tokens from a browser session");
  }
  if (!["team", "organization"].includes(kind)) fail(403, "Token is not user-managed");
  if (c.var.principal.kind === "management" && ["GET", "HEAD"].includes(c.req.method))
    return requirePermission(c, "read");
  if (await adminMayRevoke(c, kind, subject)) return;
  await requirePermission(c, "tokens");
}

function expiration(kind: TokenKind, value: unknown) {
  const current = now();
  const personalLimit = current + 90 * 86400;
  // The service-token default is evaluated at insertion, alongside created.
  if (value === undefined || value === null) return kind === "user" ? personalLimit : null;
  const text = string(value, 64);
  const day =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      text,
    )?.[1];
  const expiry = Math.floor(Date.parse(text) / 1000);
  // Date.parse accepts local dates and normalizes invalid days into the next month.
  if (
    !day ||
    !Number.isSafeInteger(expiry) ||
    new Date(day).toISOString().slice(0, 10) !== day ||
    expiry <= current ||
    (kind === "user" && expiry > personalLimit)
  )
    fail(422, "Invalid expiration date");
  return expiry;
}

async function create(c: Ctx, kind: TokenKind, subject: string, single: boolean, text: string) {
  const data = text ? object(object(JSON.parse(text)).data) : {};
  // go-tfe v1 sends an empty type. v2 sends the plural even for a singleton.
  if (
    data.type !== undefined &&
    data.type !== "" &&
    data.type !== "authentication-tokens" &&
    !(single && data.type === "authentication-token")
  )
    fail(422, "Invalid token type");
  const attrs = data.attributes === undefined ? {} : object(data.attributes);
  let description = null;
  if (single) {
    if (attrs.description != null && attrs.description !== "")
      fail(422, "Use the team token collection for named tokens");
  } else if (kind === "team") {
    description = attrs.description === "" ? emptyTeamDescription : string(attrs.description);
  } else if (attrs.description != null) description = string(attrs.description);
  const expiry = expiration(kind, attrs["expired-at"]);
  const actor = c.var.principal;
  const manage = attrs["manage-tokens"] === true;
  if (manage && !(kind === "user" && actor.owner)) fail(403, "Token management scope denied");
  const session = c.var.db;
  const issued = await newToken(
    session,
    kind,
    subject,
    expiry,
    description,
    actor.kind === "management"
      ? { createdByRun: actor.id }
      : { createdBy: actor.id, tokens: manage },
  );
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
    if (kind === "team" && String(e).includes("named_team_tokens"))
      return c.json(
        {
          errors: [
            {
              status: "422",
              title: "invalid attributes",
              detail: "Validation failed: Description has already been taken",
            },
          ],
        },
        422,
        { "Content-Type": mediaType },
      );
    throw e;
  }
  const created = records.at(-1)!.results[0];
  if (!created) fail(409, "The token recipient is no longer active.");
  const response = json(resource(created, issued.token), 201);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
async function tokenEndpoint(c: Ctx, kind: TokenKind, single: boolean) {
  const subject = c.req.param("subject") ?? c.env.ORG_NAME;
  if (kind === "organization") {
    checkOrg(c);
    // An unsupported audit-trails request must never rotate the org credential.
    if (c.req.queries("token")?.some((token) => token !== "organization"))
      fail(422, "Unsupported organization token type");
  }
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
      inventory +
        " WHERE kind=? AND subject=? AND (?=0 OR description IS NULL) ORDER BY created DESC,id",
    )
    .bind(kind, subject, Number(single))
    .all<TokenInfo>();
  if (!single)
    return list(
      c,
      results.map((t) => resource(t)),
    );
  if (!results.length) fail(404, "Token not found");
  return tokenDetail(c, results[0]);
}
async function tokenDetail(c: Ctx, t: TokenInfo) {
  if (c.req.method === "DELETE") {
    // A replacement between lookup and deletion must survive.
    const deleted = await c.var.db
      .prepare("DELETE FROM api_tokens WHERE id=? RETURNING id")
      .bind(t.id)
      .first();
    if (!deleted) fail(404, "Token not found");
    return c.body(null, 204);
  }
  return json(resource(t));
}
const teamSort = new Map([
  ["team-name", "t.name COLLATE NOCASE"],
  ["created-by", "json_extract(a.metadata,'$.createdBy')"],
  ["expired-at", "a.expires"],
  ["last-used-at", "a.last_used"],
]);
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
    const sort = c.req.query("sort") ?? "team-name";
    const column = teamSort.get(sort.replace(/^-/, ""));
    if (!column) fail(400, "Invalid team token sort");
    const order = sort.startsWith("-") ? "DESC" : "ASC";
    const { results } = await c.var.db
      .prepare(`${inventory} JOIN teams t ON t.id=a.subject
   WHERE a.kind='team' AND instr(lower(t.name),lower(?))>0 ORDER BY ${column} ${order},a.id`)
      .bind(c.req.query("q") ?? "")
      .all<TokenInfo>();
    return list(
      c,
      results.map((t) => resource(t)),
    );
  });
  app.on(["GET", "DELETE"], "/api/v2/authentication-tokens/:id", async (c) => {
    const token = await c.var.db
      .prepare(inventory + " WHERE id=? AND kind IN ('team','user')")
      .bind(c.req.param("id"))
      .first<TokenInfo>();
    if (!token) fail(404, "Token not found");
    await authorize(c, token.kind, token.subject);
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

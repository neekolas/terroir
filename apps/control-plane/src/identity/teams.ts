import { dashboard, requireEditable } from "../ownership";
import { fail, id, json, type App, type Ctx, type Row } from "../platform";
import { checkOrg, list, object, payload, string, strings } from "./common";
import { requirePermission } from "./authorization";
import { orgRole } from "./credentials";
import { inviteMember, membershipState, removeMember, updateTeam } from "./lifecycle";
import { registerGrants, relationship } from "./grants";

interface Team {
  id: string;
  name: string;
  attributes: string;
  groups_json: string;
  groups_managed: number;
  members_managed: number;
  linked: number;
}
interface Member {
  managed: number;
  id: string;
  email: string;
  subject: string | null;
  org_role: "admin" | "member";
}
async function guard(c: Ctx, permission: "manage-teams" | "owner") {
  if (c.req.method === "GET" && c.var.principal.kind === "management") return;
  await requirePermission(c, permission);
}
// POST has request order and GET has database order. Both describe the same set.
const links = (type: string, ids: string[]) => ({
  data: ids.toSorted().map((id) => ({ id, type })),
});
function includes(c: Ctx, ...allowed: string[]) {
  const requested = new Set(c.req.queries("include")?.flatMap((s) => s.split(",").filter(Boolean)));
  for (const name of requested) if (!allowed.includes(name)) fail(400, "Invalid include parameter");
  return requested;
}

function directoryResponse<T>(
  c: Ctx,
  items: T[],
  single: boolean,
  include: (page: T[]) => unknown[] | undefined,
) {
  return single ? json(items[0], 200, { included: include(items) }) : list(c, items, include);
}
function user(m: Member) {
  // A membership can exist before an Access subject has claimed it.
  return {
    id: m.id,
    type: "users",
    attributes: { username: m.subject ? m.email : "", email: m.email },
  };
}
function membership(c: Ctx, m: Member, teamIds: string[]) {
  return {
    id: m.id,
    type: "organization-memberships",
    attributes: {
      email: m.email,
      "iac-managed": !!m.managed,
      status: membershipState(m),
      "org-role": orgRole(c.env, m),
    },
    relationships: {
      organization: relationship("organizations", c.env.ORG_NAME),
      user: relationship("users", m.id),
      teams: links("teams", teamIds),
    },
  };
}
// Deleting a team also revokes its tokens and group binding. Keep that
// authority out of the ordinary team-management role, including on races.
const linked = `json_array_length(teams.groups_json)>0 OR EXISTS (
  SELECT 1 FROM api_tokens WHERE kind='team' AND subject=teams.id
    AND (expires IS NULL OR expires>unixepoch())
)`;
function mayDeleteLinked(c: Ctx) {
  const p = c.var.principal;
  return p.owner || p.kind === "boot" || (p.kind === "management" && p.scope === "apply");
}
function teamResource(c: Ctx, t: Team, userIds: string[]) {
  const p = c.var.principal;
  const writable = p.kind !== "management" || p.scope === "apply";
  return {
    type: "teams",
    id: t.id,
    attributes: {
      ...JSON.parse(t.attributes),
      "groups-managed": !!t.groups_managed,
      "members-managed": !!t.members_managed,
      name: t.name,
      "users-count": userIds.length,
      permissions: {
        "can-destroy": writable && (!t.linked || mayDeleteLinked(c)),
        "can-update-membership": writable,
      },
    },
    relationships: {
      users: links("users", userIds),
      "organization-memberships": links("organization-memberships", userIds),
    },
  };
}
async function directory(c: Ctx) {
  const session = c.var.db;
  // Terraform owns direct edges. Exposing a group member in the public set
  // makes tfe_team_organization_members try to remove it on every apply.
  // The browser shows effective access and labels both independent sources.
  const browser = dashboard(c);
  const [members, teams, relations] = await session.batch<Row>([
    session.prepare(
      "SELECT id,email,subject,org_role,managed FROM users WHERE disabled=0 ORDER BY email",
    ),
    session.prepare(`SELECT *, (${linked}) AS linked FROM teams ORDER BY name`),
    session
      .prepare(`SELECT team_id,user_id,max(direct) AS direct,max(inherited) AS inherited FROM (
      SELECT team_id,user_id,1 AS direct,0 AS inherited FROM team_memberships UNION ALL
      SELECT t.id,u.id,0,1 FROM users u JOIN json_each(u.groups_json) ug
        JOIN teams t JOIN json_each(t.groups_json) tg ON tg.value=ug.value
      WHERE ? AND u.disabled=0 AND u.groups_expiry>unixepoch()
    ) GROUP BY team_id,user_id`)
      .bind(Number(browser)),
  ]);
  const users = members.results as unknown as Member[];
  const groups = teams.results as unknown as Team[];
  const byTeam = new Map<string, Map<string, "direct" | "group" | "both">>();
  const byUser = new Map<string, string[]>();
  for (const r of relations.results) {
    const teamId = String(r.team_id);
    const userId = String(r.user_id);
    if (!byTeam.has(teamId)) byTeam.set(teamId, new Map());
    if (!byUser.has(userId)) byUser.set(userId, []);
    byTeam.get(teamId)!.set(userId, !r.direct ? "group" : r.inherited ? "both" : "direct");
    byUser.get(userId)!.push(teamId);
  }
  const teamUsers = (teamId: string) => [...(byTeam.get(teamId)?.keys() ?? [])];
  const userTeams = (userId: string) => byUser.get(userId) ?? [];
  const source = (teamId: string, userId: string) => byTeam.get(teamId)?.get(userId);
  return { browser, users, groups, teamUsers, userTeams, source };
}
async function teams(c: Ctx) {
  // The request body can stall. Authorize and take the merge snapshot only after it arrives.
  const method = c.req.method;
  const data = method === "PATCH" || method === "POST" ? object((await payload(c)).data) : {};
  await guard(c, "manage-teams");
  const teamId = c.req.param("teamId");
  if (!teamId) checkOrg(c);
  const session = c.var.db;
  const { browser, groups, users, teamUsers, userTeams } = await directory(c);
  const current = groups.find((t) => t.id === teamId);
  if (teamId && !current) fail(404, "Team not found");
  if (method === "GET") {
    const requested = includes(c, "users", "organization-memberships");
    const names = c.req.queries("filter[names]")?.flatMap((n) => n.split(","));
    const query = c.req.query("q")?.toLowerCase();
    const selected = current
      ? [current]
      : groups.filter(
          (t) =>
            (!names || names.includes(t.name)) && (!query || t.name.toLowerCase().includes(query)),
        );
    const resources = selected.map((t) => teamResource(c, t, teamUsers(t.id)));
    return directoryResponse(c, resources, !!current, (page) => {
      if (!requested.size) return;
      const memberIds = new Set(page.flatMap((t) => teamUsers(t.id)));
      const members = users.filter((m) => memberIds.has(m.id));
      return [
        ...(requested.has("users") ? members.map(user) : []),
        ...(requested.has("organization-memberships")
          ? members.map((m) => membership(c, m, userTeams(m.id)))
          : []),
      ];
    });
  }
  if (current) requireEditable(c, JSON.parse(current.attributes)["iac-managed"]);
  if (method === "DELETE") {
    const [deleted] = await session.batch([
      session
        .prepare(
          `DELETE FROM teams WHERE id=? AND attributes=? AND (? OR NOT (${linked})) RETURNING id`,
        )
        .bind(teamId!, current!.attributes, Number(mayDeleteLinked(c))),
      session
        .prepare(
          "DELETE FROM api_tokens WHERE kind='team' AND subject=? AND NOT EXISTS (SELECT 1 FROM teams WHERE id=?)",
        )
        .bind(teamId!, teamId!),
    ]);
    if (!deleted.results.length)
      fail(403, "The owner must delete teams with active tokens or group bindings.");
    return c.body(null, 204);
  }
  // The browser edits only the name. Check the value shown when the dialog
  // opened. The conditional update below guards changes after this read.
  const patch = object(data.attributes);
  if (browser && current && patch["expected-name"] !== current.name)
    fail(409, "Team name changed. Reload and review the current name.");
  const attrs: Row = {
    name: current?.name,
    ...(current && JSON.parse(current.attributes)),
    ...patch,
  };
  const name = string(attrs.name);
  if (!/^[\w .-]+$/.test(name)) fail(422, "Invalid team name");
  const fields = JSON.stringify({
    "iac-managed": !dashboard(c),
    "organization-access": object(attrs["organization-access"] ?? {}),
    visibility: attrs.visibility ?? "secret",
    "sso-team-id": attrs["sso-team-id"] ?? "",
    "allow-member-token-management": attrs["allow-member-token-management"] === true,
  });
  const statement = current
    ? session.prepare(updateTeam).bind(name, fields, current.id, current.name, current.attributes)
    : session
        .prepare("INSERT INTO teams(id,name,attributes) VALUES(?,?,?) RETURNING *")
        .bind(id("team"), name, fields);
  let result;
  try {
    result = await statement.first<Team>();
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed"))
      fail(422, "Team name is already in use");
    throw error;
  }
  if (!result) fail(409, "Team changed. Reload and try again.");
  return json(
    teamResource(c, { ...result, linked: current?.linked ?? 0 }, teamUsers(result.id)),
    current ? 200 : 201,
  );
}
function identifiers(value: unknown) {
  if (!Array.isArray(value) || value.length > 1000) fail(422, "Invalid relationship list");
  return [...new Set(value.map((v) => string(object(v).id)))];
}
async function members(c: Ctx) {
  const data = c.req.method === "POST" ? object((await payload(c)).data) : {};
  await guard(c, c.req.method === "GET" ? "manage-teams" : "owner");
  const memberId = c.req.param("membership");
  if (!memberId) checkOrg(c);
  const session = c.var.db;
  const { users, userTeams, groups, teamUsers } = await directory(c);
  const current = users.find((m) => m.id === memberId);
  if (memberId && !current) fail(404, "Membership not found");
  if (c.req.method === "GET") {
    const requested = includes(c, "user", "teams");
    const emails = c.req.queries("filter[email]")?.flatMap((s) => s.toLowerCase().split(","));
    const query = c.req.query("q")?.toLowerCase();
    const status = c.req.query("filter[status]");
    const selected = current
      ? [current]
      : users.filter(
          (m) =>
            (!emails || emails.includes(m.email)) &&
            (!query || m.email.includes(query)) &&
            (!status || membershipState(m) === status),
        );
    const resources = selected.map((m) => membership(c, m, userTeams(m.id)));
    return directoryResponse(c, resources, !!current, (page) => {
      if (!requested.size) return;
      const memberIds = new Set(page.map((m) => m.id));
      const teamIds = new Set(page.flatMap((m) => userTeams(m.id)));
      return [
        ...(requested.has("user") ? selected.filter((m) => memberIds.has(m.id)).map(user) : []),
        ...(requested.has("teams")
          ? groups.filter((t) => teamIds.has(t.id)).map((t) => teamResource(c, t, teamUsers(t.id)))
          : []),
      ];
    });
  }
  if (c.req.method === "DELETE") {
    if (!current || current.email === c.env.OWNER_EMAIL.toLowerCase())
      fail(403, "Cannot remove the owner");
    requireEditable(c, current.managed);
    await session.batch(removeMember.map((sql) => session.prepare(sql).bind(current.id)));
    return c.body(null, 204);
  }
  const email = string(object(data.attributes).email).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) fail(422, "Invalid email");
  if (users.some((m) => m.email === email)) fail(422, "Already a member");
  const rel = object(data.relationships ?? {});
  const teamIds = rel.teams ? identifiers(object(rel.teams).data) : [];
  if (dashboard(c) && teamIds.length) fail(422, "Add members from the team page.");
  const knownTeams = new Set(groups.map((t) => t.id));
  if (teamIds.some((t) => !knownTeams.has(t))) fail(422, "Team not found");
  // New membership, new ID. An old durable principal must stay revoked on re-invite.
  // A competing invite that lost the email constraint cannot grant the winner's user any teams.
  const userId = id("user");
  const statements = [
    session.prepare(inviteMember).bind(userId, email, Number(!dashboard(c))),
    session
      .prepare(`INSERT INTO team_memberships(team_id,user_id)
        SELECT j.value,u.id FROM json_each(?) j JOIN users u ON u.id=?`)
      .bind(JSON.stringify(teamIds), userId),
  ];
  if (teamIds.length)
    statements.push(
      session
        .prepare(
          "UPDATE teams SET members_managed=1 WHERE id IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM users WHERE id=?)",
        )
        .bind(JSON.stringify(teamIds), userId),
    );
  const rows = await session.batch<Member>(statements);
  const added = rows[0].results[0];
  if (!added) fail(409, "Already a member");
  return json(membership(c, added, teamIds), 201, { included: [user(added)] });
}
async function relationships(c: Ctx) {
  const requested = c.req.method === "GET" ? [] : identifiers((await payload(c)).data);
  await guard(c, "manage-teams");
  const teamId = c.req.param("teamId")!;
  const { users, groups, teamUsers, userTeams, source } = await directory(c);
  if (!groups.some((t) => t.id === teamId)) fail(404, "Team not found");
  const org = c.req.param("kind") === "organization-memberships";
  if (c.req.method === "GET") {
    const memberIds = new Set(teamUsers(teamId));
    const selected = users.filter((m) => memberIds.has(m.id));
    return list(
      c,
      selected.map((m) => {
        const entry = org ? membership(c, m, userTeams(m.id)) : user(m);
        return {
          ...entry,
          attributes: { ...entry.attributes, "membership-source": source(teamId, m.id) },
        };
      }),
    );
  }
  const session = c.var.db;
  const membersByKey = new Map(users.map((m) => [m.id, m]));
  if (!org) for (const member of users) membersByKey.set(member.email, member);
  const memberIds = requested.map((key) => {
    const member = membersByKey.get(key);
    if (!member) fail(422, "Member not found");
    if (c.req.method === "DELETE" && source(teamId, member.id) === "group")
      fail(
        422,
        "Membership comes from an identity provider group. Change the group or its team binding.",
      );
    return member.id;
  });
  // The provider sends the whole set at once. Batch a replacement atomically
  // and bind one JSON array regardless of the number of requested members.
  const ids = JSON.stringify(memberIds);
  const team = groups.find((t) => t.id === teamId)!;
  requireEditable(c, team.members_managed);
  const managed = Number(!dashboard(c));
  const writes = [
    session
      .prepare("UPDATE teams SET members_managed=? WHERE id=? AND members_managed=? RETURNING id")
      .bind(managed, teamId, team.members_managed),
  ];
  if (c.req.method === "DELETE" || c.req.method === "PATCH") {
    writes.push(
      session
        .prepare(
          `DELETE FROM team_memberships WHERE team_id=? AND EXISTS(SELECT 1 FROM teams WHERE id=? AND members_managed=?) AND (? OR user_id IN (SELECT value FROM json_each(?)))`,
        )
        .bind(teamId, teamId, managed, Number(c.req.method === "PATCH"), ids),
    );
  }
  if (c.req.method !== "DELETE") {
    writes.push(
      session
        .prepare(`INSERT OR IGNORE INTO team_memberships(team_id,user_id)
        SELECT ?,id FROM users WHERE disabled=0 AND id IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM teams WHERE id=? AND members_managed=?)`)
        .bind(teamId, ids, teamId, managed),
    );
  }
  const [saved] = await session.batch(writes);
  if (!saved.results.length) fail(409, "Membership changed. Reload and try again.");
  return c.body(null, 204);
}

async function setRole(c: Ctx) {
  const actor = c.var.principal;
  if (actor.kind !== "user" || actor.tokenId || !actor.scope?.startsWith("access:"))
    fail(403, "Only the owner’s browser session can change organization roles");
  const { role } = await payload(c);
  await requirePermission(c, "owner");
  const userId = c.req.param("id")!;
  if (userId === actor.id) fail(403, "The owner’s role cannot be changed");
  if (role !== "member" && role !== "admin") fail(422, "Expected member or admin");
  const updated = await c.var.db
    .prepare(
      `UPDATE users SET org_role=? WHERE id=? AND email<>?
     AND disabled=0 AND managed=0 AND subject IS NOT NULL RETURNING id`,
    )
    .bind(role, userId, c.env.OWNER_EMAIL)
    .first();
  if (!updated) fail(404, "Active member not found");
  return c.json({ id: userId, role });
}

export function registerTeams(app: App) {
  app.put("/api/internal/users/:id/role", setRole);
  registerGrants(app);
  app.on(["GET", "POST"], "/api/v2/organizations/:org/teams", teams);
  app.on(["GET", "PATCH", "DELETE"], "/api/v2/teams/:teamId", teams);
  app.on(["GET", "POST"], "/api/v2/organizations/:org/organization-memberships", members);
  app.on(["GET", "DELETE"], "/api/v2/organization-memberships/:membership", members);
  app.on(
    ["GET", "POST", "PATCH", "DELETE"],
    "/api/v2/teams/:teamId/relationships/:kind{users|organization-memberships}",
    relationships,
  );
  for (const path of ["/api/v1/admin/team-bindings/:id", "/api/internal/team-bindings/:id"])
    app.on(["GET", "PUT", "DELETE"], path, async (c) => {
      await guard(c, "owner");
      const teamId = c.req.param("id");
      const session = c.var.db;
      const team = await session
        .prepare("SELECT groups_json,groups_managed FROM teams WHERE id=?")
        .bind(teamId)
        .first<Team>();
      if (!team) fail(404, "Team not found");
      if (c.req.method === "GET") {
        const groups = strings(JSON.parse(team.groups_json));
        if (!groups.length) fail(404, "Binding not found");
        return c.json({ id: teamId, groups });
      }
      requireEditable(c, team.groups_managed);
      const groups = c.req.method === "DELETE" ? [] : strings((await payload(c)).groups);
      if (c.req.method === "PUT") await guard(c, "owner");
      const updated = await session
        .prepare(
          "UPDATE teams SET groups_json=?,groups_managed=? WHERE id=? AND groups_json=? AND groups_managed=? RETURNING id",
        )
        .bind(
          JSON.stringify(groups),
          Number(!dashboard(c) && groups.length > 0),
          teamId,
          team.groups_json,
          team.groups_managed,
        )
        .first();
      if (!updated) fail(409, "Team binding changed. Reload and try again.");
      return c.req.method === "DELETE" ? c.body(null, 204) : c.json({ id: teamId, groups });
    });
}

// Each transition checks its source state in the statement that writes the target.
// No returned row means a conflict, never permission to retry with the stale input.
export const updateTeam = `UPDATE teams SET name=?,attributes=?
  WHERE id=? AND name=? AND attributes=? RETURNING *`;

export function membershipState(user: { subject: string | null; disabled?: number }) {
  if (user.disabled) return "disabled";
  return user.subject ? "active" : "invited";
}

// Keep the Access subject and latest assertion timestamp across re-invites.
// A verified assertion must repopulate groups for the new membership.
export const inviteMember = `INSERT INTO users(id,email,managed) VALUES(?,?,?)
  ON CONFLICT(email) DO UPDATE SET id=excluded.id,managed=excluded.managed,disabled=0,org_role='member',
    groups_json='[]',groups_expiry=0
  WHERE users.disabled=1 RETURNING *`;

// One transaction makes the old principal unusable and clears its credentials.
export const removeMember = [
  "UPDATE users SET disabled=1,org_role='member',groups_json='[]',groups_expiry=0 WHERE id=?",
  "DELETE FROM team_memberships WHERE user_id=?",
  "DELETE FROM api_tokens WHERE kind='user' AND subject=?",
  "DELETE FROM oauth_authorization_codes WHERE user_id=?",
  "DELETE FROM agent_access WHERE user_id=?",
  "DELETE FROM agent_rules WHERE user_id=?",
] as const;

export const createPolicy = `INSERT INTO github_oidc_trust_rules(project_id,workspace_id,policy,revision,id)
  VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id`;
export const updatePolicy = `UPDATE github_oidc_trust_rules
  SET project_id=?,workspace_id=?,policy=?,revision=? WHERE id=? AND revision=? RETURNING id`;

// A token is live only while both the bearer and its backing subject are valid.
// Check membership at issuance too, serialized with disabling a user or removing a team.
export const liveToken =
  "SELECT * FROM api_tokens WHERE id=? AND (expires IS NULL OR expires>unixepoch())";
export const activeUserQuery =
  "SELECT * FROM users WHERE id=? AND disabled=0 AND subject IS NOT NULL";
// An agent acts only while the organization, the person and the admins all allow it.
export const liveAgent = `SELECT u.* FROM (${activeUserQuery}) u
  JOIN organization_settings s ON s.agents_enabled=1
  WHERE NOT EXISTS (SELECT 1 FROM agent_access a WHERE a.user_id=u.id AND (a.off OR a.blocked))`;
const issueBearer = (expiry = "?") =>
  `INSERT INTO api_tokens(id,hash,kind,subject,expires,description,metadata) SELECT ?,?,?,?,${expiry},?,?`;
// Use the same UTC clock as created. SQLite, like Go's AddDate, rolls Feb 29
// forward to March 1 if the target year has no leap day.
const issueTeamOrOrg = issueBearer("coalesce(?,unixepoch('now','+2 years'))");
export const issueToken = {
  service: issueBearer() + " RETURNING *",
  ci:
    issueBearer() + " WHERE NOT EXISTS (SELECT 1 FROM ci_oidc_jti_replay WHERE jti=?) RETURNING id",
  organization: issueTeamOrOrg + " RETURNING *",
  team: issueTeamOrOrg + " WHERE EXISTS (SELECT 1 FROM teams WHERE id=?) RETURNING *",
  user: issueBearer() + ` WHERE EXISTS (${activeUserQuery}) RETURNING *`,
  // Redeem and consume in one transaction. Only the first contender can mint,
  // even if several readers have already verified the same challenge.
  oauth:
    issueBearer() +
    ` WHERE EXISTS (${activeUserQuery})
    AND EXISTS (SELECT 1 FROM oauth_authorization_codes
      WHERE hash=? AND user_id=? AND expires>unixepoch()) RETURNING *`,
};
export const authorizeCode = `INSERT INTO oauth_authorization_codes(hash,user_id,challenge,redirect_uri,expires)
  SELECT ?,id,?,?,unixepoch()+60 FROM users WHERE id=? AND disabled=0 AND subject IS NOT NULL RETURNING user_id`;
export const consumeCode = "DELETE FROM oauth_authorization_codes WHERE hash=?";

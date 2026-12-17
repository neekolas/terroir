-- Subject is bound once on Access login, including pre-invited email addresses.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  subject TEXT UNIQUE,
  owner INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  groups_json TEXT NOT NULL DEFAULT '[]',
  groups_expiry INTEGER NOT NULL DEFAULT 0,
  assertion_iat INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  attributes TEXT NOT NULL,
  groups_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE team_memberships (
  team_id TEXT REFERENCES teams ON DELETE CASCADE NOT NULL,
  user_id TEXT REFERENCES users ON DELETE CASCADE NOT NULL,
  PRIMARY KEY(team_id,user_id)
);
CREATE INDEX membership_user ON team_memberships(user_id);

-- A single primary snapshot can resolve both membership and grants after a move.
CREATE TABLE team_grants (
  id TEXT PRIMARY KEY,
  team_id TEXT REFERENCES teams ON DELETE CASCADE NOT NULL,
  project_id TEXT REFERENCES projects ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces ON DELETE CASCADE,
  attributes TEXT NOT NULL,
  CHECK ((workspace_id IS NULL) <> (project_id IS NULL)),
  UNIQUE (team_id,project_id),
  UNIQUE (team_id,workspace_id)
);
CREATE TABLE github_oidc_trust_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces ON DELETE CASCADE,
  policy TEXT NOT NULL,
  revision TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR project_id IS NOT NULL)
);
CREATE TABLE ci_oidc_jti_replay (
  jti TEXT PRIMARY KEY,
  expires INTEGER NOT NULL
);
CREATE INDEX replay_expiry ON ci_oidc_jti_replay(expires);
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('user','organization','team','management','ci')),
  subject TEXT NOT NULL,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  expires INTEGER,
  last_used INTEGER,
  description TEXT,
  metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX token_expiry ON api_tokens(expires);
CREATE INDEX token_subject ON api_tokens(kind,subject);
CREATE UNIQUE INDEX singleton_org_token ON api_tokens(kind) WHERE kind='organization';
CREATE TABLE bootstrap_revocations (hash TEXT PRIMARY KEY);
CREATE TABLE oauth_authorization_codes (
  hash TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users ON DELETE CASCADE NOT NULL,
  challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX codes_expiry ON oauth_authorization_codes(expires);
CREATE UNIQUE INDEX named_team_tokens ON api_tokens(subject,ifnull(description,'')) WHERE kind='team';

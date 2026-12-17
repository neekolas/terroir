-- Project names use the ASCII alphabet accepted by the API. A collision on a
-- prerelease install must stop the upgrade for an explicit rename, never merge IDs.
CREATE UNIQUE INDEX projects_name_nocase ON projects(name COLLATE NOCASE);

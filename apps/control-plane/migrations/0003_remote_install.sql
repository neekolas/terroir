-- A single compare-and-swap record reserves the owner, workspace and run.
-- An empty workspace alone is never sufficient to reopen installation.
CREATE TABLE remote_install (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  record TEXT NOT NULL CHECK(json_valid(record))
) STRICT;

-- The cursor only advances over a clear prefix while this revision stays enabled.
CREATE TABLE deployment_gate (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL,
  through_id TEXT NOT NULL,
  checked INTEGER NOT NULL
) STRICT;
INSERT INTO deployment_gate VALUES (1, 0, 0, '', 0);

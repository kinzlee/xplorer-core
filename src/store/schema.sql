-- The log is the system of record. Everything else in this service is a
-- projection rebuilt from it, which is what makes the Phase 1 gate meaningful:
-- if state can only be reached by folding these rows, a replay cannot drift.

CREATE TABLE IF NOT EXISTS events (
  tenant_id     TEXT    NOT NULL,
  seq           INTEGER NOT NULL,
  recorded_at   TEXT    NOT NULL,
  actor_user_id TEXT    NOT NULL,
  actor_role_id TEXT    NOT NULL,
  type          TEXT    NOT NULL,
  subject_kind  TEXT    NOT NULL,
  subject_id    TEXT    NOT NULL,
  payload       TEXT    NOT NULL,
  prev_hash     TEXT    NOT NULL,
  hash          TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, seq)
) STRICT;

-- Append-only is enforced here, not by asking callers nicely. A migration that
-- needs to drop these has to say so out loud, which is the point.
CREATE TRIGGER IF NOT EXISTS events_no_update
BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only: update refused'); END;

CREATE TRIGGER IF NOT EXISTS events_no_delete
BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only: delete refused'); END;

-- Every read is tenant-scoped, so the tenant column leads every index.
CREATE INDEX IF NOT EXISTS events_by_subject
  ON events (tenant_id, subject_kind, subject_id, seq);

-- SQLite can't alter a CHECK constraint. Rebuild the table with stopped allowed, preserving rows.
-- legacy_alter_table keeps the gate views' references to turn_log unchanged while the table is replaced.
PRAGMA legacy_alter_table = ON;

DROP TRIGGER IF EXISTS diagnostic_turn_log_insert;
DROP TRIGGER IF EXISTS diagnostic_turn_log_update;
DROP INDEX IF EXISTS turn_log_agent_time;

ALTER TABLE turn_log RENAME TO turn_log_before_stopped;

CREATE TABLE turn_log (
  id                 TEXT PRIMARY KEY,
  agent_key          TEXT NOT NULL,
  event_kind         TEXT NOT NULL,
  batch_size         INTEGER NOT NULL,
  outcome            TEXT NOT NULL CHECK (outcome IN ('acted', 'quiet', 'refused_budget', 'lapsed', 'no_access', 'model_failed', 'too_long', 'poison', 'no_model', 'stale', 'not_admitted', 'stopped')),
  refused_for_budget INTEGER NOT NULL CHECK (refused_for_budget IN (0, 1)),
  cost_micro         INTEGER NOT NULL,
  attempts           INTEGER NOT NULL,
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER NOT NULL,
  history_trimmed    INTEGER NOT NULL DEFAULT 0 CHECK (history_trimmed IN (0, 1))
);

INSERT INTO turn_log (id, agent_key, event_kind, batch_size, outcome, refused_for_budget, cost_micro, attempts, started_at, finished_at, history_trimmed)
SELECT id, agent_key, event_kind, batch_size, outcome, refused_for_budget, cost_micro, attempts, started_at, finished_at, history_trimmed
FROM turn_log_before_stopped;

DROP TABLE turn_log_before_stopped;
CREATE INDEX turn_log_agent_time ON turn_log (agent_key, finished_at);

CREATE TRIGGER diagnostic_turn_log_insert
BEFORE INSERT ON turn_log
WHEN NEW.event_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR typeof(NEW.batch_size) != 'integer'
  OR typeof(NEW.cost_micro) != 'integer'
  OR typeof(NEW.attempts) != 'integer'
  OR typeof(NEW.started_at) != 'integer'
  OR typeof(NEW.finished_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

CREATE TRIGGER diagnostic_turn_log_update
BEFORE UPDATE ON turn_log
WHEN NEW.event_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR typeof(NEW.batch_size) != 'integer'
  OR typeof(NEW.cost_micro) != 'integer'
  OR typeof(NEW.attempts) != 'integer'
  OR typeof(NEW.started_at) != 'integer'
  OR typeof(NEW.finished_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

PRAGMA legacy_alter_table = OFF;

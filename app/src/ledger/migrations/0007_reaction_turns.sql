DROP TRIGGER IF EXISTS diagnostic_turn_log_insert;
CREATE TRIGGER IF NOT EXISTS diagnostic_turn_log_insert
BEFORE INSERT ON turn_log
WHEN NEW.event_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR typeof(NEW.batch_size) != 'integer'
  OR typeof(NEW.cost_micro) != 'integer'
  OR typeof(NEW.attempts) != 'integer'
  OR typeof(NEW.started_at) != 'integer'
  OR typeof(NEW.finished_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_turn_log_update;
CREATE TRIGGER IF NOT EXISTS diagnostic_turn_log_update
BEFORE UPDATE ON turn_log
WHEN NEW.event_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR typeof(NEW.batch_size) != 'integer'
  OR typeof(NEW.cost_micro) != 'integer'
  OR typeof(NEW.attempts) != 'integer'
  OR typeof(NEW.started_at) != 'integer'
  OR typeof(NEW.finished_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_unasked_message_insert;
CREATE TRIGGER IF NOT EXISTS diagnostic_unasked_message_insert
BEFORE INSERT ON unasked_message
WHEN NEW.text IS NOT ''
  OR NEW.trigger_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR (NEW.day IS NOT NULL AND NEW.day IS NOT date(NEW.day, '+0 days'))
  OR typeof(NEW.at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_unasked_message_update;
CREATE TRIGGER IF NOT EXISTS diagnostic_unasked_message_update
BEFORE UPDATE ON unasked_message
WHEN NEW.text IS NOT ''
  OR NEW.trigger_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin')
  OR (NEW.day IS NOT NULL AND NEW.day IS NOT date(NEW.day, '+0 days'))
  OR typeof(NEW.at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_task_insert;
CREATE TRIGGER IF NOT EXISTS diagnostic_task_insert
BEFORE INSERT ON task
WHEN NEW.ref IS NOT ''
  OR NEW.title IS NOT ''
  OR NEW.cause_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin', 'prune')
  OR typeof(NEW.opened_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_task_update;
CREATE TRIGGER IF NOT EXISTS diagnostic_task_update
BEFORE UPDATE ON task
WHEN NEW.ref IS NOT ''
  OR NEW.title IS NOT ''
  OR NEW.cause_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin', 'prune')
  OR typeof(NEW.opened_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_task_fact_insert;
CREATE TRIGGER IF NOT EXISTS diagnostic_task_fact_insert
BEFORE INSERT ON task_fact
WHEN NEW.ref IS NOT ''
  OR NEW.detail IS NOT '{}'
  OR NEW.kind NOT IN ('opened', 'proposed', 'plan_accepted', 'closed', 'expired', 'group_outcome', 'job_started', 'booking_made', 'booking_confirmed', 'booking_denied', 'approved')
  OR NEW.cause_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin', 'prune')
  OR typeof(NEW.at) != 'integer'
  OR typeof(NEW.cause_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

DROP TRIGGER IF EXISTS diagnostic_task_fact_update;
CREATE TRIGGER IF NOT EXISTS diagnostic_task_fact_update
BEFORE UPDATE ON task_fact
WHEN NEW.ref IS NOT ''
  OR NEW.detail IS NOT '{}'
  OR NEW.kind NOT IN ('opened', 'proposed', 'plan_accepted', 'closed', 'expired', 'group_outcome', 'job_started', 'booking_made', 'booking_confirmed', 'booking_denied', 'approved')
  OR NEW.cause_kind NOT IN ('message', 'reaction', 'choice', 'lifecycle', 'wakeup', 'checkin', 'prune')
  OR typeof(NEW.at) != 'integer'
  OR typeof(NEW.cause_at) != 'integer'
BEGIN SELECT RAISE(ABORT, 'invalid diagnostic row'); END;

export const ROUTINE_OUTBOX = `o.trigger_kind = 'wakeup' AND EXISTS (
  SELECT 1 FROM wakeup WHERE id = CAST(substr(o.event_key, length('wake:') + 1) AS INTEGER) AND repeat IS NOT NULL
)`;

function savedItemTriggers(table: string): string {
  return ["INSERT", "UPDATE", "DELETE"].map((op) => {
    const personOnly = table !== "wakeup" ? "" : op === "UPDATE" ? "WHEN OLD.origin = 'person' OR NEW.origin = 'person'"
      : `WHEN ${op === "DELETE" ? "OLD" : "NEW"}.origin = 'person'`;
    return `CREATE TRIGGER saved_${table}_${op} AFTER ${op} ON ${table} ${personOnly}
      BEGIN UPDATE saved_items SET revision = revision + 1; END;`;
  }).join("\n");
}

const SHARED_MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE agent (
    one              INTEGER PRIMARY KEY CHECK (one = 1),
    agent_key        TEXT NOT NULL,
    channel          TEXT NOT NULL,
    channel_user_id  TEXT NOT NULL,
    tz               TEXT NOT NULL,
    checkin_local    TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
    status_at        INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL
  );

  CREATE TABLE inbox (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key    TEXT NOT NULL UNIQUE,
    kind         TEXT NOT NULL,
    payload      TEXT NOT NULL,
    received_at  INTEGER NOT NULL,
    ready_at     INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts     INTEGER NOT NULL DEFAULT 0,
    outcome      TEXT,
    finished_at  INTEGER
  );
  CREATE INDEX inbox_ready ON inbox (status, ready_at, seq);

  CREATE TABLE turn (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    role       TEXT NOT NULL CHECK (role IN ('person', 'agent', 'note')),
    text       TEXT NOT NULL,
    at         INTEGER NOT NULL,
    event_key  TEXT NOT NULL
  );

  CREATE TABLE memory (
    one              INTEGER PRIMARY KEY CHECK (one = 1),
    summary          TEXT NOT NULL DEFAULT '',
    through_turn_seq INTEGER NOT NULL DEFAULT 0,
    updated_at       INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO memory (one) VALUES (1);

  CREATE TABLE memory_note (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    text       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    event_key  TEXT NOT NULL
  );

  CREATE TABLE wakeup (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    key         TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('reminder', 'checkin')),
    origin      TEXT NOT NULL CHECK (origin IN ('person', 'agent', 'system')),
    note        TEXT NOT NULL,
    due_at      INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'fired', 'skipped', 'cancelled')),
    created_at  INTEGER NOT NULL,
    created_by  TEXT NOT NULL,
    closed_at   INTEGER,
    CHECK ((kind = 'checkin') = (origin = 'system'))
  );
  CREATE UNIQUE INDEX wakeup_pending_key ON wakeup (key) WHERE status = 'pending';
  CREATE INDEX wakeup_due ON wakeup (status, due_at);

  CREATE TABLE outbox (
    id             TEXT PRIMARY KEY,
    event_key      TEXT NOT NULL,
    trigger_kind   TEXT NOT NULL,
    intent         TEXT NOT NULL CHECK (intent IN ('reply', 'requested', 'unasked')),
    texts          TEXT NOT NULL,
    reply_token    TEXT,
    reply_expires  INTEGER,
    ready_at       INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'sending', 'sent', 'dropped')),
    admitted_day   TEXT,
    in_doubt       INTEGER NOT NULL DEFAULT 0,
    attempts       INTEGER NOT NULL DEFAULT 0,
    via            TEXT,
    drop_reason    TEXT,
    created_at     INTEGER NOT NULL,
    closed_at      INTEGER
  );
  CREATE INDEX outbox_ready ON outbox (status, ready_at);
  CREATE INDEX outbox_admitted ON outbox (admitted_day) WHERE intent = 'unasked';

  CREATE TABLE spend_month (
    month          TEXT PRIMARY KEY,
    spent_micro    INTEGER NOT NULL DEFAULT 0,
    leased_micro   INTEGER NOT NULL DEFAULT 0,
    lease_seq      INTEGER NOT NULL DEFAULT 0,
    lease_pending  INTEGER
  );

  CREATE TABLE reservation (
    id             TEXT PRIMARY KEY,
    month          TEXT NOT NULL,
    purpose        TEXT NOT NULL,
    model          TEXT NOT NULL,
    estimate_micro INTEGER NOT NULL,
    event_key      TEXT,
    created_at     INTEGER NOT NULL
  );

  CREATE TABLE log_outbox (
    id         TEXT PRIMARY KEY,
    stream     TEXT NOT NULL,
    row        TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE log_flush (
    one          INTEGER PRIMARY KEY CHECK (one = 1),
    failures     INTEGER NOT NULL DEFAULT 0,
    retry_at     INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO log_flush (one) VALUES (1);
  `,
  `
  ALTER TABLE memory ADD COLUMN compaction_failures INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memory ADD COLUMN compaction_retry_at INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE box (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    name               TEXT NOT NULL,
    host               TEXT NOT NULL CHECK (host IN ('fly', 'static')),
    url                TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('provisioning', 'signed_out', 'signed_in', 'failed')),
    state_at           INTEGER NOT NULL,
    link_sent_at       INTEGER,
    signin_poll_until  INTEGER,
    error              TEXT,
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_at            INTEGER
  );
  `,
  `
  CREATE TABLE box_next (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    name               TEXT NOT NULL,
    host               TEXT NOT NULL CHECK (host IN ('fly', 'static')),
    url                TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('provisioning', 'signed_out', 'signed_in', 'failed', 'reclaiming')),
    state_at           INTEGER NOT NULL,
    link_sent_at       INTEGER,
    signin_poll_until  INTEGER,
    error              TEXT,
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_at            INTEGER,
    poll_at            INTEGER,
    reclaim_at         INTEGER
  );
  INSERT INTO box_next (one, name, host, url, state, state_at, link_sent_at, signin_poll_until, error, attempts, next_at, poll_at)
    SELECT one, name, host, url, state, state_at, link_sent_at, signin_poll_until, error, attempts, next_at,
           CASE state WHEN 'signed_out' THEN next_at END
    FROM box;
  DROP TABLE box;
  ALTER TABLE box_next RENAME TO box;
  `,
  `
  CREATE TABLE plan (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    trial_ends_at      INTEGER NOT NULL,
    own_subscription   TEXT,
    own_plan           TEXT CHECK (own_plan IN ('standard', 'plus', 'ai')),
    seat_subscription  TEXT,
    seat_owner         TEXT,
    updated_at         INTEGER NOT NULL,
    CHECK ((own_subscription IS NULL) = (own_plan IS NULL)),
    CHECK ((seat_subscription IS NULL) = (seat_owner IS NULL))
  );
  CREATE TABLE billing_event (
    id  TEXT PRIMARY KEY,
    at  INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE plan_next (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    trial_ends_at      INTEGER,
    own_subscription   TEXT,
    own_plan           TEXT CHECK (own_plan IN ('standard', 'plus', 'ai')),
    seat_subscription  TEXT,
    seat_owner         TEXT,
    updated_at         INTEGER NOT NULL,
    CHECK ((own_subscription IS NULL) = (own_plan IS NULL)),
    CHECK ((seat_subscription IS NULL) = (seat_owner IS NULL))
  );
  INSERT INTO plan_next (one, trial_ends_at, own_subscription, own_plan, seat_subscription, seat_owner, updated_at)
    SELECT one, NULL, own_subscription, own_plan, seat_subscription, seat_owner, updated_at FROM plan;
  DROP TABLE plan;
  ALTER TABLE plan_next RENAME TO plan;
  `,
  `
  CREATE TABLE checkout_session (
    id          TEXT PRIMARY KEY,
    event_key   TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE box_next (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    name               TEXT NOT NULL,
    host               TEXT NOT NULL CHECK (host IN ('fly', 'static')),
    url                TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('provisioning', 'signed_out', 'signed_in', 'reclaiming')),
    state_at           INTEGER NOT NULL,
    link_sent_at       INTEGER,
    signin_poll_until  INTEGER,
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_at            INTEGER,
    poll_at            INTEGER,
    reclaim_at         INTEGER,
    reclaim_reason     TEXT CHECK (reclaim_reason IN ('unused', 'failed', 'retired')),
    retire_at          INTEGER,
    image              TEXT,
    ensure_at          INTEGER,
    CHECK ((state = 'reclaiming') = (reclaim_reason IS NOT NULL))
  );
  INSERT INTO box_next (one, name, host, url, state, state_at, link_sent_at, signin_poll_until, attempts, next_at, poll_at, reclaim_at,
                        reclaim_reason)
    SELECT one, name, host, url, CASE state WHEN 'failed' THEN 'reclaiming' ELSE state END, state_at, link_sent_at, signin_poll_until,
           CASE state WHEN 'failed' THEN 0 ELSE attempts END, CASE state WHEN 'failed' THEN state_at ELSE next_at END, poll_at, reclaim_at,
           CASE state WHEN 'failed' THEN 'failed' WHEN 'reclaiming' THEN 'unused' END
    FROM box;
  DROP TABLE box;
  ALTER TABLE box_next RENAME TO box;
  `,
  `
  ALTER TABLE agent ADD COLUMN language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('th', 'en'));
  UPDATE agent SET language = 'th' WHERE channel = 'line';
  `,
  `
  CREATE TABLE task (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ref         TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('plan', 'booking', 'site', 'group', 'other')),
    title       TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'closed', 'expired')),
    opened_at   INTEGER NOT NULL,
    cause_key   TEXT NOT NULL,
    touched_at  INTEGER NOT NULL,
    closed_at   INTEGER,
    CHECK ((status = 'open') = (closed_at IS NULL))
  );
  CREATE UNIQUE INDEX task_open_ref ON task (ref) WHERE status = 'open';

  CREATE TABLE task_fact (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id          INTEGER NOT NULL REFERENCES task (id),
    kind             TEXT NOT NULL,
    ref              TEXT NOT NULL DEFAULT '',
    detail           TEXT NOT NULL DEFAULT '{}',
    completes        INTEGER NOT NULL DEFAULT 0 CHECK (completes IN (0, 1)),
    person_decision  INTEGER NOT NULL DEFAULT 0 CHECK (person_decision IN (0, 1)),
    cause_key        TEXT NOT NULL,
    cause_kind       TEXT NOT NULL,
    cause_at         INTEGER NOT NULL,
    at               INTEGER NOT NULL,
    UNIQUE (task_id, kind, ref)
  );
  CREATE INDEX task_fact_task ON task_fact (task_id, at);

  CREATE TABLE proposal (
    id          TEXT PRIMARY KEY,
    task_id     INTEGER NOT NULL REFERENCES task (id),
    version     INTEGER NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('plan', 'approval')),
    text        TEXT NOT NULL,
    outbox_id   TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'superseded', 'closed')),
    created_at  INTEGER NOT NULL,
    decided_at  INTEGER,
    UNIQUE (task_id, version)
  );
  CREATE UNIQUE INDEX proposal_open ON proposal (task_id) WHERE status = 'open';
  CREATE INDEX proposal_outbox ON proposal (outbox_id);

  CREATE TABLE admission (
    one       INTEGER PRIMARY KEY CHECK (one = 1),
    state     TEXT NOT NULL CHECK (state IN ('waitlisted', 'consenting', 'admitted', 'removed')),
    reason    TEXT CHECK (reason IN ('no_code', 'bad_code', 'used', 'full')),
    cohort    TEXT CHECK (cohort IN ('recruit', 'joiner', 'staff')),
    half      TEXT CHECK (half IN ('th_line', 'intl_telegram')),
    code      TEXT,
    inviter   TEXT,
    state_at  INTEGER NOT NULL,
    told_on   TEXT,
    CHECK ((state = 'waitlisted') = (reason IS NOT NULL)),
    CHECK ((state = 'admitted') = (cohort IS NOT NULL)),
    CHECK (state != 'consenting' OR code IS NOT NULL)
  );
  INSERT INTO admission (one, state, cohort, state_at) SELECT 1, 'admitted', 'staff', created_at FROM agent;

  ALTER TABLE wakeup ADD COLUMN task_id INTEGER;
  ALTER TABLE wakeup ADD COLUMN bookkeeping INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE outbox ADD COLUMN task_id INTEGER;
  ALTER TABLE outbox ADD COLUMN purpose TEXT CHECK (purpose IN ('task_followup', 'bookkeeping', 'unlinked'));
  ALTER TABLE outbox ADD COLUMN choice TEXT;
  ALTER TABLE outbox ADD COLUMN reply_only INTEGER NOT NULL DEFAULT 0;
  UPDATE outbox SET purpose = 'unlinked' WHERE intent = 'unasked';
  `,
  `
  CREATE TABLE model_key (
    one              INTEGER PRIMARY KEY CHECK (one = 1),
    provider         TEXT NOT NULL,
    base_url         TEXT NOT NULL,
    model            TEXT NOT NULL,
    auth             TEXT NOT NULL CHECK (auth IN ('x-api-key', 'bearer')),
    mode             TEXT NOT NULL CHECK (mode IN ('strict', 'loose')),
    kid              TEXT NOT NULL,
    iv               BLOB NOT NULL,
    ciphertext       BLOB NOT NULL,
    hint             TEXT NOT NULL,
    cap_micro        INTEGER NOT NULL,
    backup           INTEGER NOT NULL DEFAULT 0 CHECK (backup IN (0, 1)),
    backup_asked_at  INTEGER,
    revision         INTEGER NOT NULL,
    connected_at     INTEGER NOT NULL,
    fault            TEXT CHECK (fault IN ('credential', 'payment', 'model', 'rate', 'unreadable')),
    failures         INTEGER NOT NULL DEFAULT 0,
    rest_until       INTEGER,
    told_at          INTEGER,
    CHECK ((fault IS NULL) = (failures = 0)),
    CHECK (fault IS NOT NULL OR (rest_until IS NULL AND told_at IS NULL))
  );
  CREATE TABLE key_revision (
    one       INTEGER PRIMARY KEY CHECK (one = 1),
    revision  INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO key_revision (one) VALUES (1);

  CREATE TABLE owned_group (
    group_key  TEXT PRIMARY KEY,
    version    INTEGER NOT NULL
  );

  DROP TABLE spend_month;
  CREATE TABLE spend_month (
    scope        TEXT NOT NULL CHECK (scope IN ('byok', 'included')),
    month        TEXT NOT NULL,
    spent_micro  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, month)
  );

  CREATE TABLE reservation_next (
    id              TEXT PRIMARY KEY,
    month           TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('byok', 'included')),
    purpose         TEXT NOT NULL,
    model           TEXT NOT NULL,
    backend         TEXT NOT NULL CHECK (backend IN ('api', 'key', 'included')),
    estimate_micro  INTEGER NOT NULL,
    instance        TEXT NOT NULL,
    created_at      INTEGER NOT NULL
  );
  INSERT INTO reservation_next (id, month, scope, purpose, model, backend, estimate_micro, instance, created_at)
    SELECT id, month, 'included', purpose, 'anthropic:' || model, 'api', estimate_micro, '', created_at FROM reservation;
  DROP TABLE reservation;
  ALTER TABLE reservation_next RENAME TO reservation;
  `,
  `
  CREATE TABLE plan_next (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    trial_ends_at      INTEGER,
    own_subscription   TEXT,
    own_plan           TEXT CHECK (own_plan IN ('standard', 'plus', 'included')),
    seat_subscription  TEXT,
    seat_owner         TEXT,
    updated_at         INTEGER NOT NULL,
    CHECK ((own_subscription IS NULL) = (own_plan IS NULL)),
    CHECK ((seat_subscription IS NULL) = (seat_owner IS NULL))
  );
  INSERT INTO plan_next (one, trial_ends_at, own_subscription, own_plan, seat_subscription, seat_owner, updated_at)
    SELECT one, trial_ends_at, own_subscription, CASE own_plan WHEN 'ai' THEN 'included' ELSE own_plan END, seat_subscription, seat_owner, updated_at
    FROM plan;
  DROP TABLE plan;
  ALTER TABLE plan_next RENAME TO plan;
  `,
  `
  CREATE TABLE key_ticket (
    nonce_hash  TEXT PRIMARY KEY,
    expires_at  INTEGER NOT NULL,
    revision    INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'validating', 'saved', 'failed')),
    outcome     TEXT,
    created_at  INTEGER NOT NULL,
    CHECK ((status IN ('saved', 'failed')) = (outcome IS NOT NULL))
  );
  `,
  `
  CREATE TABLE model_key_next (
    one              INTEGER PRIMARY KEY CHECK (one = 1),
    provider         TEXT NOT NULL,
    base_url         TEXT NOT NULL,
    model            TEXT NOT NULL,
    auth             TEXT NOT NULL CHECK (auth IN ('x-api-key', 'bearer')),
    mode             TEXT NOT NULL CHECK (mode IN ('strict', 'loose')),
    kid              TEXT NOT NULL,
    iv               BLOB NOT NULL,
    ciphertext       BLOB NOT NULL,
    hint             TEXT NOT NULL,
    cap_micro        INTEGER NOT NULL,
    backup           INTEGER NOT NULL DEFAULT 0 CHECK (backup IN (0, 1)),
    backup_asked_at  INTEGER,
    revision         INTEGER NOT NULL,
    connected_at     INTEGER NOT NULL,
    fault            TEXT CHECK (fault IN ('credential', 'payment', 'model', 'rate', 'unreadable')),
    failures         INTEGER NOT NULL DEFAULT 0,
    rest_until       INTEGER,
    told_on          TEXT,
    CHECK ((fault IS NULL) = (failures = 0)),
    CHECK (fault IS NOT NULL OR (rest_until IS NULL AND told_on IS NULL))
  );
  INSERT INTO model_key_next (one, provider, base_url, model, auth, mode, kid, iv, ciphertext, hint, cap_micro, backup, backup_asked_at, revision,
                              connected_at, fault, failures, rest_until)
    SELECT one, provider, base_url, model, auth, mode, kid, iv, ciphertext, hint, cap_micro, backup, backup_asked_at, revision,
           connected_at, fault, failures, rest_until FROM model_key;
  DROP TABLE model_key;
  ALTER TABLE model_key_next RENAME TO model_key;
  `,
  `
  ALTER TABLE model_key ADD COLUMN unreadable_under TEXT;
  `,
  `
  CREATE TABLE box_next (
    one                INTEGER PRIMARY KEY CHECK (one = 1),
    name               TEXT NOT NULL,
    host               TEXT NOT NULL CHECK (host IN ('fly', 'static')),
    url                TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('provisioning', 'signed_out', 'signed_in', 'reclaiming')),
    state_at           INTEGER NOT NULL,
    link_sent_at       INTEGER,
    signin_poll_until  INTEGER,
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_at            INTEGER,
    poll_at            INTEGER,
    reclaim_at         INTEGER,
    reclaim_reason     TEXT CHECK (reclaim_reason IN ('unused', 'failed', 'retired', 'removed')),
    retire_at          INTEGER,
    image              TEXT,
    ensure_at          INTEGER,
    CHECK ((state = 'reclaiming') = (reclaim_reason IS NOT NULL))
  );
  INSERT INTO box_next SELECT one, name, host, url, state, state_at, link_sent_at, signin_poll_until, attempts, next_at, poll_at, reclaim_at,
                              reclaim_reason, retire_at, image, ensure_at FROM box;
  DROP TABLE box;
  ALTER TABLE box_next RENAME TO box;

  ALTER TABLE agent ADD COLUMN claude_plan_at INTEGER;
  UPDATE agent SET claude_plan_at = (SELECT state_at FROM box) WHERE EXISTS (SELECT 1 FROM box);
  `,
  `
  ALTER TABLE wakeup ADD COLUMN repeat TEXT CHECK (repeat IN ('daily', 'weekdays', 'weekly'));
  ALTER TABLE wakeup ADD COLUMN repeat_anchor TEXT CHECK ((repeat IS NULL) = (repeat_anchor IS NULL));
  `,
  `
  CREATE TABLE box_session (
    one       INTEGER PRIMARY KEY CHECK (one = 1),
    id        TEXT,
    seen_seq  INTEGER NOT NULL,
    memory    TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE box_session ADD COLUMN reply_backfill TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE inbox ADD COLUMN catch_up TEXT CHECK (catch_up IN ('earlier', 'joined'));
  CREATE INDEX inbox_waiting_for_access ON inbox(received_at) WHERE status = 'done' AND catch_up = 'earlier';
  `,
  `
  ALTER TABLE inbox ADD COLUMN catch_up_budget TEXT;
  `,
  `
  CREATE TABLE saved_items (
    one               INTEGER PRIMARY KEY CHECK (one = 1),
    revision          INTEGER NOT NULL DEFAULT 0,
    snapshot          TEXT,
    snapshot_revision INTEGER,
    cursor_item       INTEGER NOT NULL DEFAULT 0,
    cursor_offset     INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO saved_items (one) VALUES (1);
  CREATE TABLE saved_item (
    ordinal   INTEGER PRIMARY KEY,
    kind      TEXT NOT NULL CHECK (kind IN ('note', 'reminder', 'task', 'setting')),
    source_id INTEGER NOT NULL
  );

  ALTER TABLE outbox ADD COLUMN saved_snapshot TEXT;
  ALTER TABLE outbox ADD COLUMN saved_item INTEGER;
  ALTER TABLE outbox ADD COLUMN saved_offset INTEGER
    CHECK ((saved_item IS NULL AND saved_offset IS NULL AND saved_snapshot IS NULL)
        OR (saved_item IS NOT NULL AND saved_offset IS NOT NULL AND texts = '[]' AND intent = 'reply' AND choice IS NULL));

  CREATE TRIGGER saved_settings_update AFTER UPDATE OF language, tz, checkin_local ON agent
  WHEN NEW.language IS NOT OLD.language OR NEW.tz IS NOT OLD.tz OR NEW.checkin_local IS NOT OLD.checkin_local
  BEGIN UPDATE saved_items SET revision = revision + 1; END;
  ${["memory_note", "wakeup", "task", "task_fact"].map(savedItemTriggers).join("\n")}
  `,
  `
  DELETE FROM log_outbox;
  UPDATE log_flush SET failures = 0, retry_at = 0;
  `,
  `
  CREATE TABLE forget (
    one         INTEGER PRIMARY KEY CHECK (one = 1),
    epoch       INTEGER NOT NULL DEFAULT 0,
    op          TEXT,
    opened_at   INTEGER,
    cutoff_at   INTEGER,
    cutoff_seq  INTEGER,
    CHECK ((op IS NULL) = (opened_at IS NULL)),
    CHECK (cutoff_seq IS NULL OR cutoff_at IS NOT NULL)
  );
  INSERT INTO forget (one) VALUES (1);
  ALTER TABLE box ADD COLUMN volume TEXT;
  `,
  `
  CREATE TABLE billing_alert (
    subscription_ids TEXT PRIMARY KEY,
    delivery_id      TEXT NOT NULL,
    ready_at         INTEGER,
    notified        INTEGER NOT NULL DEFAULT 0
  );
  `,
  `
  ALTER TABLE billing_alert ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE billing_alert ADD COLUMN closed_as TEXT CHECK (closed_as IN ('sent', 'gone'));
  `,
  `
  ALTER TABLE billing_alert ADD COLUMN operator_route TEXT;
  ALTER TABLE billing_alert ADD COLUMN telegram_redirect TEXT;
  ALTER TABLE billing_alert ADD COLUMN destination_wait INTEGER NOT NULL DEFAULT 0;
  UPDATE billing_alert SET ready_at = unixepoch() * 1000, notified = 0, closed_as = NULL WHERE closed_as = 'gone';
  `,
  `
  ALTER TABLE checkout_session ADD COLUMN closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1));
  `,
  `
  CREATE TABLE outside_write (
    id            TEXT PRIMARY KEY,
    intent        TEXT NOT NULL UNIQUE,
    provider      TEXT NOT NULL,
    action        TEXT NOT NULL,
    operation_id  TEXT NOT NULL UNIQUE,
    args          TEXT NOT NULL,
    epoch         INTEGER NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('approval_pending', 'ready', 'verifying', 'uncertain', 'succeeded', 'failed', 'dropped')),
    attempt       INTEGER NOT NULL DEFAULT 0,
    in_doubt      INTEGER NOT NULL DEFAULT 0 CHECK (in_doubt IN (0, 1)),
    lease_until   INTEGER,
    receipt       TEXT,
    failure       TEXT,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    CHECK ((receipt IS NULL) = (status IS NOT 'succeeded')),
    CHECK (failure IS NULL OR status IN ('failed', 'uncertain'))
  );

  CREATE TABLE outside_approval (
    id           TEXT PRIMARY KEY,
    write_id     TEXT NOT NULL UNIQUE REFERENCES outside_write (id),
    owner_key    TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'consumed', 'refused', 'expired')),
    expires_at   INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    decided_at   INTEGER,
    decided_by   TEXT,
    consumed_at  INTEGER,
    CHECK ((status = 'consumed') = (consumed_at IS NOT NULL))
  );

  CREATE TRIGGER outside_write_immutable
  BEFORE UPDATE OF intent, provider, action, operation_id, args, epoch ON outside_write
  BEGIN
    SELECT RAISE (ABORT, 'outside write action is immutable');
  END;

  CREATE TRIGGER outside_approval_immutable
  BEFORE UPDATE OF write_id, owner_key ON outside_approval
  BEGIN
    SELECT RAISE (ABORT, 'outside approval binding is immutable');
  END;
  `,
  `
  CREATE TABLE rate_event (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    kind  TEXT NOT NULL CHECK (kind IN ('feedback', 'invite')),
    at    INTEGER NOT NULL
  );
  CREATE INDEX rate_event_kind_at ON rate_event (kind, at);
  `,
  `
  CREATE TABLE routine_delivery (
    at         INTEGER NOT NULL,
    sending_id TEXT UNIQUE
  );
  INSERT INTO routine_delivery (at, sending_id)
    SELECT COALESCE(o.closed_at, o.ready_at), CASE WHEN o.status = 'sending' THEN o.id END
    FROM outbox o
    WHERE (o.status IN ('sent', 'sending') OR o.in_doubt = 1) AND ${ROUTINE_OUTBOX};
  `,
  `
  ALTER TABLE forget ADD COLUMN phase TEXT CHECK (phase IN ('review', 'erase'));
  ALTER TABLE forget ADD COLUMN code TEXT;
  ALTER TABLE forget ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE forget ADD COLUMN deleted TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE forget ADD COLUMN retry_at INTEGER;
  ALTER TABLE forget ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE forget ADD COLUMN notice_at INTEGER;
  ALTER TABLE forget ADD COLUMN notices INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE forget ADD COLUMN held_told_at INTEGER;
  ALTER TABLE forget ADD COLUMN reply_token TEXT;
  ALTER TABLE forget ADD COLUMN reply_expires INTEGER;
  ALTER TABLE forget ADD COLUMN receipt TEXT;
  ALTER TABLE outbox ADD COLUMN privacy TEXT CHECK (privacy IN ('page', 'notice', 'receipt'));
  ALTER TABLE outbox ADD COLUMN epoch INTEGER CHECK ((privacy IS NULL) = (epoch IS NULL));
  `,
];

const REPLY_QUOTE_MIGRATIONS = [
  `
  CREATE TABLE line_message (
    id          TEXT PRIMARY KEY,
    outbox_id   TEXT NOT NULL,
    position    INTEGER NOT NULL CHECK (position >= 0),
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX line_message_outbox ON line_message (outbox_id);
  `,
  `
  ALTER TABLE forget ADD COLUMN completed_at INTEGER;
  UPDATE forget SET completed_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE receipt IS NOT NULL AND completed_at IS NULL;
  `,
];

const BOX_SETUP_MIGRATION = `
  ALTER TABLE box ADD COLUMN setup TEXT;
`;

// A Telegram date covers its whole second. A LINE quote supplies an id and no date.
export function privateQuoteMatch(id: string, at: string): string {
  return `EXISTS (SELECT 1 FROM private_quote_id WHERE id = ${id})
    OR EXISTS (
      SELECT 1 FROM private_quote_window
      WHERE (${id} IS NULL OR id_missing = 1) AND start_at <= ${at} + 999 AND end_at >= ${at}
    )`;
}

export const DROP_PRIVATE_INBOX_QUOTES = `
  UPDATE inbox SET payload = json_remove(payload, '$.quote')
  WHERE CASE WHEN json_valid(payload) THEN
    ${privateQuoteMatch("json_extract(payload, '$.quote.id')", "json_extract(payload, '$.quote.at')")}
  END
`;

export const CLEAR_PRIVATE_OUTBOX = `
  UPDATE outbox SET texts = '[]', correction_spans = NULL, options = NULL, reply_token = NULL, reply_expires = NULL
  WHERE transient = 1 AND status IN ('sent', 'dropped')
`;

const MAIN_MIGRATIONS = [
  ...SHARED_MIGRATIONS,
  ...REPLY_QUOTE_MIGRATIONS,
  BOX_SETUP_MIGRATION,
  `
  CREATE TABLE box_turn_month (
    month  TEXT PRIMARY KEY,
    turns  INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS undo_turn (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key     TEXT NOT NULL UNIQUE,
    batch_keys    TEXT NOT NULL,
    cancelled_ids TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    undone_at     INTEGER
  );
  `,
  `
  ALTER TABLE outbox ADD COLUMN options TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS export_request (
    outbox_id TEXT PRIMARY KEY REFERENCES outbox (id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS export_link (
    token_hash TEXT NOT NULL,
    part       INTEGER NOT NULL,
    payload    BLOB NOT NULL,
    file_name  TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (token_hash, part)
  );
  CREATE INDEX IF NOT EXISTS export_link_expires ON export_link (expires_at);
  `,
  `
  ALTER TABLE wakeup ADD COLUMN time_zone TEXT;
  `,
];

const CORRECTION_MIGRATIONS = [
  `
  ALTER TABLE turn ADD COLUMN transient INTEGER NOT NULL DEFAULT 0 CHECK (transient IN (0, 1));
  `,
  `
  ALTER TABLE turn ADD COLUMN correction_spans TEXT;
  ALTER TABLE outbox ADD COLUMN correction_spans TEXT;
  `,
  `
  ALTER TABLE outbox ADD COLUMN transient INTEGER NOT NULL DEFAULT 0 CHECK (transient IN (0, 1));
  UPDATE outbox SET transient = 1 WHERE EXISTS (
    SELECT 1 FROM turn WHERE turn.event_key = outbox.event_key AND transient = 1 AND outbox.privacy IS NULL
  );
  ALTER TABLE forget ADD COLUMN quote_rewrites_before INTEGER;
  UPDATE forget SET quote_rewrites_before = (
    SELECT MAX(at) FROM (
      SELECT at FROM turn WHERE transient = 1
      UNION ALL SELECT received_at FROM inbox WHERE kind = 'message' AND payload = '{}'
    )
  );
  CREATE TABLE quote_rewrite (
    digest     TEXT PRIMARY KEY,
    text       TEXT,
    expires_at INTEGER CHECK ((text IS NULL) = (expires_at IS NULL))
  );
  `,
  `
  CREATE INDEX turn_event_key ON turn (event_key);
  CREATE INDEX outbox_event_key ON outbox (event_key);
  ALTER TABLE outbox ADD COLUMN telegram_message_id TEXT;
  CREATE INDEX outbox_telegram_message ON outbox (telegram_message_id) WHERE telegram_message_id IS NOT NULL;
  CREATE TABLE private_quote_id (id TEXT PRIMARY KEY);
  CREATE TABLE private_quote_window (
    start_at   INTEGER NOT NULL,
    end_at     INTEGER NOT NULL CHECK (end_at >= start_at),
    id_missing INTEGER NOT NULL CHECK (id_missing IN (0, 1)),
    PRIMARY KEY (start_at, end_at, id_missing)
  );

  UPDATE outbox SET transient = 1 WHERE transient = 0 AND privacy IS NULL AND EXISTS (
    SELECT 1 FROM turn WHERE turn.event_key = outbox.event_key AND transient = 1
  );
  INSERT OR IGNORE INTO private_quote_window (start_at, end_at, id_missing)
    SELECT at, at, 1 FROM turn WHERE role = 'person' AND transient = 1;
  INSERT OR IGNORE INTO private_quote_window (start_at, end_at, id_missing)
    SELECT received_at, MAX(received_at, COALESCE(finished_at, received_at)), 1
    FROM inbox WHERE kind = 'message' AND payload = '{}';
  INSERT OR IGNORE INTO private_quote_window (start_at, end_at, id_missing)
    SELECT created_at, MAX(created_at, COALESCE(closed_at, created_at)) + 1000, 1
    FROM outbox WHERE transient = 1;
  INSERT OR IGNORE INTO private_quote_id (id)
    SELECT l.id FROM line_message l JOIN outbox o ON o.id = l.outbox_id WHERE o.transient = 1;
  DELETE FROM line_message WHERE outbox_id IN (SELECT id FROM outbox WHERE transient = 1);

  -- A legacy digest may have outlived its turn and inbox row. Only quotes we can prove safe may cross this cutoff.
  UPDATE forget SET quote_rewrites_before = MAX(COALESCE(quote_rewrites_before, 0), CAST(unixepoch('subsec') * 1000 AS INTEGER))
    WHERE EXISTS (SELECT 1 FROM quote_rewrite WHERE text IS NULL);
  DELETE FROM quote_rewrite WHERE text IS NULL;
  ${DROP_PRIVATE_INBOX_QUOTES};
  `,
];

const CLEAR_PRIVATE_HISTORY = `
  DELETE FROM box_session WHERE EXISTS (SELECT 1 FROM turn WHERE transient = 1);
  DELETE FROM turn WHERE transient = 1;
  ${CLEAR_PRIVATE_OUTBOX};
`;

const ADD_CONSENT_VERSION = "ALTER TABLE admission ADD COLUMN consent_version INTEGER";

const ADD_CONNECTIONS = `
  CREATE TABLE IF NOT EXISTS connection (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('mail', 'calendar')),
    state TEXT NOT NULL CHECK (state IN ('active', 'paused')),
    revision INTEGER NOT NULL CHECK (revision > 0),
    settings TEXT NOT NULL,
    iv BLOB NOT NULL,
    ciphertext BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS connection_ticket (
    nonce_hash TEXT PRIMARY KEY,
    expires INTEGER NOT NULL
  );
`;

const ADD_CONNECTION_ITEMS = `
  CREATE TABLE IF NOT EXISTS connection_item (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    expires INTEGER NOT NULL
  );
`;

const PAGE_WATCH = `
  CREATE TABLE IF NOT EXISTS page_watch (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    url TEXT NOT NULL,
    rule TEXT NOT NULL,
    end_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL,
    checked_at INTEGER,
    last_value TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    closed_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS page_watch_active_key ON page_watch(key) WHERE closed_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS outbox_watch_event ON outbox(event_key) WHERE event_key GLOB 'watch:*';
  ALTER TABLE saved_item RENAME TO saved_item_before_watches;
  CREATE TABLE saved_item (
    ordinal INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'reminder', 'task', 'watch', 'setting')),
    source_id INTEGER NOT NULL
  );
  INSERT INTO saved_item SELECT * FROM saved_item_before_watches;
  DROP TABLE saved_item_before_watches;
  CREATE TRIGGER IF NOT EXISTS saved_watch_insert AFTER INSERT ON page_watch
    BEGIN UPDATE saved_items SET revision = revision + 1; END;
  CREATE TRIGGER IF NOT EXISTS saved_watch_delete AFTER DELETE ON page_watch
    BEGIN UPDATE saved_items SET revision = revision + 1; END;
`;

const REQUESTED_WATCH_NOTICES = `
  UPDATE outbox SET intent = 'requested', trigger_kind = 'background', admitted_day = NULL, purpose = NULL
  WHERE event_key GLOB 'watch:*' AND intent = 'unasked';
`;

const CONVERSATION_RESTART = `
  ALTER TABLE memory ADD COLUMN conversation_after_turn_seq INTEGER NOT NULL DEFAULT 0;
`;

/** Positions Telegram accepted, with their provider message id when Telegram returned one. */
const OUTBOX_SENT_PARTS = "ALTER TABLE outbox ADD COLUMN sent_parts TEXT NOT NULL DEFAULT '[]'";

const OUTBOX_FILES = `
  CREATE TABLE IF NOT EXISTS outbox_file (
    outbox_id TEXT PRIMARY KEY REFERENCES outbox(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    caption TEXT,
    bytes BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    upload_started INTEGER NOT NULL DEFAULT 0,
    approved_nonce TEXT
  );
`;

const MONTHLY_AND_INTERVAL_REPEATS = `
  CREATE TABLE wakeup_next (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    key         TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('reminder', 'checkin')),
    origin      TEXT NOT NULL CHECK (origin IN ('person', 'agent', 'system')),
    note        TEXT NOT NULL,
    due_at      INTEGER NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'fired', 'skipped', 'cancelled')),
    created_at  INTEGER NOT NULL,
    created_by  TEXT NOT NULL,
    closed_at   INTEGER,
    task_id     INTEGER,
    bookkeeping INTEGER NOT NULL DEFAULT 0,
    repeat CHECK (repeat IN ('daily', 'weekdays', 'weekly', 'monthly')
      OR (typeof(repeat) IN ('integer', 'real') AND repeat BETWEEN 2 AND 30 AND repeat = CAST(repeat AS INTEGER))),
    repeat_anchor TEXT CHECK ((repeat IS NULL) = (repeat_anchor IS NULL)),
    time_zone   TEXT,
    CHECK ((kind = 'checkin') = (origin = 'system'))
  );
  INSERT INTO wakeup_next (id, key, kind, origin, note, due_at, status, created_at, created_by,
                           closed_at, task_id, bookkeeping, repeat, repeat_anchor, time_zone)
    SELECT id, key, kind, origin, note, due_at, status, created_at, created_by,
           closed_at, task_id, bookkeeping, repeat, repeat_anchor, time_zone FROM wakeup;
  -- A deleted wake-up may still have an outbox event keyed by its ID.
  UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'wakeup'), 0))
    WHERE name = 'wakeup_next';
  DROP TABLE wakeup;
  ALTER TABLE wakeup_next RENAME TO wakeup;
  CREATE UNIQUE INDEX wakeup_pending_key ON wakeup (key) WHERE status = 'pending';
  CREATE INDEX wakeup_due ON wakeup (status, due_at);
  ${savedItemTriggers("wakeup")}
`;

const AFTER_CORRECTIONS = [
  CLEAR_PRIVATE_HISTORY, ADD_CONSENT_VERSION, PAGE_WATCH, REQUESTED_WATCH_NOTICES, CONVERSATION_RESTART, OUTBOX_SENT_PARTS, OUTBOX_FILES,
  ADD_CONNECTIONS, ADD_CONNECTION_ITEMS, MONTHLY_AND_INTERVAL_REPEATS,
];

export const MIGRATIONS: readonly string[] = [...MAIN_MIGRATIONS, ...CORRECTION_MIGRATIONS, ...AFTER_CORRECTIONS];

export function migrate(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  const row = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'schema_version'").toArray()[0];
  const record = (version: number) =>
    sql.exec("INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(version));
  const version = row ? Number(row.v) : 0;
  const shared = SHARED_MIGRATIONS.length;
  const afterQuotes = shared + REPLY_QUOTE_MIGRATIONS.length;
  const hasColumn = (table: string, column: string) =>
    sql.exec("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column).toArray().length > 0;
  const apply = (migration: string) => {
    if (migration === ADD_CONSENT_VERSION && hasColumn("admission", "consent_version")) return;
    if (migration === CONVERSATION_RESTART && hasColumn("memory", "conversation_after_turn_seq")) return;
    if (migration === OUTBOX_SENT_PARTS && hasColumn("outbox", "sent_parts")) return;
    sql.exec(migration);
  };
  // Earlier correction branches used main's migration numbers for different changes.
  if (version > shared && version <= MAIN_MIGRATIONS.length &&
      hasColumn("turn", "transient") && !hasColumn("wakeup", "time_zone")) {
    const mainVersion = hasColumn("box", "setup") ? afterQuotes + 1
      : hasColumn("forget", "completed_at") ? afterQuotes : shared;
    const correctionsApplied = hasColumn("outbox", "telegram_message_id") ? 4
      : hasColumn("outbox", "transient") ? 3
      : hasColumn("turn", "correction_spans") ? 2 : 1;
    storage.transactionSync(() => {
      for (const migration of MAIN_MIGRATIONS.slice(mainVersion)) sql.exec(migration);
      for (const migration of CORRECTION_MIGRATIONS.slice(correctionsApplied)) sql.exec(migration);
      for (const migration of AFTER_CORRECTIONS) apply(migration);
      record(MIGRATIONS.length);
    });
    return;
  }
  for (let i = version; i < MIGRATIONS.length; i++) {
    const migration = MIGRATIONS[i];
    storage.transactionSync(() => {
      apply(migration);
      record(i + 1);
    });
  }
}

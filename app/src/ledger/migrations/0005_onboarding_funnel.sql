CREATE TABLE IF NOT EXISTS onboarding_event (
  id        TEXT PRIMARY KEY,
  agent_key TEXT NOT NULL,
  route     TEXT NOT NULL CHECK (route IN ('claude', 'key', 'mistral')),
  step      TEXT NOT NULL CHECK (step IN ('started', 'saved')),
  language  TEXT NOT NULL CHECK (language IN ('en', 'th')),
  outcome   TEXT NOT NULL,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS onboarding_event_agent_time ON onboarding_event (agent_key, at);

DROP VIEW IF EXISTS gate_onboarding;
CREATE VIEW gate_onboarding AS
WITH routes(route) AS (VALUES ('claude'), ('key'), ('mistral')),
     languages(language) AS (VALUES ('en'), ('th')),
     starts AS (
       SELECT agent_key, route, language, MIN(at) AS started_at
       FROM onboarding_event
       WHERE step = 'started'
       GROUP BY agent_key, route, language
     ),
     saved AS (
       SELECT s.agent_key, s.route, s.language, s.started_at,
              (SELECT MIN(e.at) FROM onboarding_event e
                WHERE e.agent_key = s.agent_key AND e.route = s.route AND e.step = 'saved' AND e.at >= s.started_at) AS saved_at
       FROM starts s
     ),
     funnel AS (
       SELECT s.agent_key, s.route, s.language, s.started_at, s.saved_at,
              CASE WHEN s.saved_at IS NULL THEN NULL ELSE
                (SELECT MIN(m.at) FROM model_call m
                  WHERE m.agent_key = s.agent_key AND m.purpose = 'turn' AND m.status IN ('settled', 'usage_missing') AND m.at >= s.saved_at)
              END AS replied_at
       FROM saved s
     ),
     counted AS (
       SELECT r.route, l.language,
              COUNT(f.agent_key) AS started,
              COALESCE(SUM(f.saved_at IS NOT NULL), 0) AS saved,
              COALESCE(SUM(f.replied_at IS NOT NULL AND f.replied_at - f.started_at <= 600000), 0) AS replied_10m
       FROM routes r CROSS JOIN languages l
       LEFT JOIN funnel f ON f.route = r.route AND f.language = l.language
       GROUP BY r.route, l.language
     )
SELECT route, language, started, saved, replied_10m,
       COALESCE(replied_10m * 1.0 / NULLIF(started, 0), 0) AS replied_10m_rate
FROM counted;

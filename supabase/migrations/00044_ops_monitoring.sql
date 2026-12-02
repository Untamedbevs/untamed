-- ============================================================================
-- Untamed Beverages - operations monitoring
--
-- Until now a failed background job or an unhandled error left nothing behind
-- but a line in Vercel's logs. Two tables give staff something to look at and
-- the app something to alert from:
--
--   ops_alerts   one row per problem (an error, a failed or silent cron, a
--                stuck queue, an order that needs a person). A dedupe key
--                collapses repeats into one row with a count, so a job that
--                fails every minute sends one email, not 1,440.
--   cron_runs    one row per run of each scheduled job: when it started, how
--                long it took, whether it worked and what it reported. The
--                watchdog (/api/cron/ops-watch) reads it to notice a job that
--                has stopped running.
--
-- Service role only; staff read both through /admin/system.
-- Safe to re-run.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS ops_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'error' | 'cron_failure' | 'cron_stale' | 'queue_stuck' | 'order' | 'config' | 'other'
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  -- Where it happened, e.g. 'cron/reconcile-orders' or 'api/contact'.
  scope TEXT NOT NULL,
  message TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- A repeat with the same key bumps `occurrences` instead of adding a row.
  dedupe_key TEXT UNIQUE,
  occurrences INTEGER NOT NULL DEFAULT 1,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ops_alerts_open
  ON ops_alerts (last_seen_at DESC)
  WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS cron_runs (
  id BIGSERIAL PRIMARY KEY,
  job TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  -- NULL while running (or if the function was killed before it could report).
  ok BOOLEAN,
  duration_ms INTEGER,
  summary JSONB,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_cron_runs_job_started
  ON cron_runs (job, started_at DESC);

ALTER TABLE ops_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cron_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops_alerts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE cron_runs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE cron_runs_id_seq FROM PUBLIC, anon, authenticated;

-- Record a problem. A new dedupe key inserts a row (is_new = true: the caller
-- sends the notification); a known key that is still open bumps its count; a
-- known key that was resolved reopens it and counts as new again.
CREATE OR REPLACE FUNCTION ops_record_alert(
  p_kind TEXT,
  p_severity TEXT,
  p_scope TEXT,
  p_message TEXT,
  p_details JSONB DEFAULT '{}'::jsonb,
  p_dedupe_key TEXT DEFAULT NULL
)
RETURNS TABLE (alert_id UUID, is_new BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_id UUID;
  v_resolved TIMESTAMPTZ;
BEGIN
  IF p_dedupe_key IS NOT NULL THEN
    SELECT a.id, a.resolved_at INTO v_id, v_resolved
    FROM ops_alerts a
    WHERE a.dedupe_key = p_dedupe_key
    FOR UPDATE;

    IF FOUND THEN
      UPDATE ops_alerts a
      SET occurrences = a.occurrences + 1,
          last_seen_at = now(),
          message = left(p_message, 2000),
          details = COALESCE(p_details, '{}'::jsonb),
          resolved_at = NULL,
          resolved_by = NULL,
          notified_at = CASE WHEN v_resolved IS NULL THEN a.notified_at ELSE NULL END
      WHERE a.id = v_id;
      RETURN QUERY SELECT v_id, v_resolved IS NOT NULL;
      RETURN;
    END IF;
  END IF;

  BEGIN
    INSERT INTO ops_alerts (kind, severity, scope, message, details, dedupe_key)
    VALUES (
      p_kind,
      CASE WHEN p_severity IN ('info', 'warning', 'critical') THEN p_severity ELSE 'warning' END,
      p_scope, left(p_message, 2000), COALESCE(p_details, '{}'::jsonb), p_dedupe_key
    )
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- Another request recorded the same key at the same moment.
    UPDATE ops_alerts a
    SET occurrences = a.occurrences + 1, last_seen_at = now()
    WHERE a.dedupe_key = p_dedupe_key
    RETURNING a.id INTO v_id;
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END;

  RETURN QUERY SELECT v_id, true;
END;
$$;

REVOKE ALL ON FUNCTION ops_record_alert(TEXT, TEXT, TEXT, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ops_record_alert(TEXT, TEXT, TEXT, TEXT, JSONB, TEXT) TO service_role;

COMMIT;

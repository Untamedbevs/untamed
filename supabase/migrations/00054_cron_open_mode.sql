-- ============================================================================
-- Untamed Beverages - scheduled jobs that are safe to call without a secret
--
-- The scheduled jobs are web addresses Vercel calls on a timer, protected by
-- CRON_SECRET. If that secret is ever missing in production the choice was
-- between "anyone can run them as often as they like" (how it was) and
-- "nothing runs at all" (how this branch first fixed it), and the second
-- would stop email sending and order reconciling on deploy.
--
-- cron_claim_run gives a third option the app uses only while CRON_SECRET is
-- unset: a job may start only if it is due, decided here in the database from
-- its last successful run and a minimum interval matched to its schedule.
-- An extra call is a no-op. Nobody can make a job run more often than it is
-- scheduled to, and two calls arriving together cannot both start it.
--
-- A call is refused (NULL) when, for this job:
--   - a successful run started within the minimum interval, or
--   - a run is still in progress (started within p_running_grace_seconds and
--     not yet reported), or
--   - a failed run started within the last minute (or the interval, if
--     shorter), so a failing job cannot be hammered either.
-- Otherwise the run is recorded as started and its id returned.
--
-- When CRON_SECRET is set the app does not use this at all.
-- Service role only. Adds one function; changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION cron_claim_run(
  p_job TEXT,
  p_min_interval_seconds INTEGER,
  p_running_grace_seconds INTEGER DEFAULT 300
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id BIGINT;
BEGIN
  IF p_job IS NULL OR p_job = '' OR p_min_interval_seconds IS NULL OR p_min_interval_seconds < 1 THEN
    RAISE EXCEPTION 'cron_claim_run needs a job name and a positive interval'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One decision at a time per job.
  PERFORM pg_advisory_xact_lock(hashtext('cron_claim_run:' || p_job));

  IF EXISTS (
    SELECT 1 FROM cron_runs
     WHERE job = p_job AND ok IS TRUE
       AND started_at > now() - make_interval(secs => p_min_interval_seconds)
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM cron_runs
     WHERE job = p_job AND ok IS NULL
       AND started_at > now() - make_interval(secs => GREATEST(p_running_grace_seconds, 1))
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM cron_runs
     WHERE job = p_job AND ok IS FALSE
       AND started_at > now() - make_interval(secs => LEAST(p_min_interval_seconds, 60))
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO cron_runs (job) VALUES (p_job) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION cron_claim_run(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cron_claim_run(TEXT, INTEGER, INTEGER) TO service_role;

COMMIT;

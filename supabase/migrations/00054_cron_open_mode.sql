-- ============================================================================
-- Untamed Beverages - scheduled jobs that are safe to call without a secret
--
-- The scheduled jobs are web addresses Vercel calls on a timer, protected by
-- CRON_SECRET. If that secret is ever missing in production the choice was
-- between "anyone can run them as often as they like" and "nothing runs at
-- all", and the second would stop email sending and order reconciling.
--
-- cron_claim_slot gives a third option, used by the app only while
-- CRON_SECRET is unset: each job runs at most once per slot of its own
-- schedule. The app turns the job's cron expression into a period and an
-- offset (every 15 minutes = 900 s from :00; daily at 14:00 UTC = 86400 s
-- from 14:00), and this function works out the current slot from the
-- database's clock. The slot is claimed in cron_runs; whoever claims it runs
-- the job, every other call in that slot is a no-op.
--
-- Why slots and not "a minimum interval since the last run": with an
-- interval, a call made just before the scheduled time runs the job early,
-- and Vercel's real call then finds the interval not yet passed and is
-- skipped. A slot can only be claimed once its time has come, so an early
-- call finds the previous slot already used and does nothing, and the real
-- call claims the new one.
--
-- A slot whose run failed, or was cut off (no result after
-- p_running_grace_seconds), may be tried again, up to p_max_attempts runs in
-- that slot. A run of the job still in progress, from any slot or started any
-- other way (with the secret, or by "Run now"), blocks a new claim: two runs
-- of one job never overlap (the email sender, for one, must not).
--
-- When CRON_SECRET is set, or a super admin uses "Run now", the app does not
-- use this at all: those runs have no slot.
--
-- Adds two nullable columns, a unique index and one function; drops the
-- interval-based function an earlier draft of this migration added. Changes
-- no data. Service role only. Safe to re-run.
-- ============================================================================

BEGIN;

ALTER TABLE cron_runs
  ADD COLUMN IF NOT EXISTS slot_start TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS slot_attempt SMALLINT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_runs_slot_attempt
  ON cron_runs (job, slot_start, slot_attempt)
  WHERE slot_start IS NOT NULL;

DROP FUNCTION IF EXISTS cron_claim_run(TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION cron_claim_slot(
  p_job TEXT,
  p_period_seconds INTEGER,
  p_offset_seconds INTEGER DEFAULT 0,
  p_max_attempts INTEGER DEFAULT 3,
  p_running_grace_seconds INTEGER DEFAULT 90
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_epoch DOUBLE PRECISION := extract(epoch FROM now());
  v_slot TIMESTAMPTZ;
  v_attempts INTEGER;
  v_id BIGINT;
BEGIN
  IF p_job IS NULL OR p_job = ''
     OR p_period_seconds IS NULL OR p_period_seconds < 60
     OR p_offset_seconds IS NULL OR p_offset_seconds < 0 OR p_offset_seconds >= p_period_seconds
     OR p_max_attempts IS NULL OR p_max_attempts < 1 THEN
    RAISE EXCEPTION 'cron_claim_slot needs a job, a period of at least 60 s and an offset inside it'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The most recent scheduled time at or before now, by the database's clock.
  v_slot := to_timestamp(
    floor((v_epoch - p_offset_seconds) / p_period_seconds) * p_period_seconds + p_offset_seconds
  );

  -- One decision at a time per job.
  PERFORM pg_advisory_xact_lock(hashtext('cron_claim_slot:' || p_job));

  -- This slot's run already succeeded.
  IF EXISTS (SELECT 1 FROM cron_runs WHERE job = p_job AND slot_start = v_slot AND ok IS TRUE) THEN
    RETURN NULL;
  END IF;

  -- A run of this job is still going (this slot's, an earlier one's, or one
  -- with no slot): never two at once.
  IF EXISTS (
    SELECT 1 FROM cron_runs
     WHERE job = p_job AND ok IS NULL
       AND started_at > now() - make_interval(secs => GREATEST(p_running_grace_seconds, 1))
  ) THEN
    RETURN NULL;
  END IF;

  -- Failed or cut-off runs may be retried, a bounded number of times.
  SELECT count(*) INTO v_attempts FROM cron_runs WHERE job = p_job AND slot_start = v_slot;
  IF v_attempts >= p_max_attempts THEN
    RETURN NULL;
  END IF;

  INSERT INTO cron_runs (job, slot_start, slot_attempt)
  VALUES (p_job, v_slot, v_attempts + 1)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION cron_claim_slot(TEXT, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cron_claim_slot(TEXT, INTEGER, INTEGER, INTEGER, INTEGER) TO service_role;

COMMIT;

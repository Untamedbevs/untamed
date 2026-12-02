-- ============================================================================
-- Untamed Beverages - an email blast is not sendable until it is fully queued
--
-- The sender (the every-minute cron) claims due rows from scheduled_messages
-- with this function. It took any pending row, whatever state its campaign was
-- in. Two consequences:
--
--   - A blast became sendable from its first queued row. If queueing failed
--     partway (it is written in chunks of 1,000), the people in the earlier
--     chunks had already been mailed and the rest never were.
--   - "Paused" and "awaiting approval" meant nothing to the sender.
--
-- Now rows whose campaign is a draft (still being queued), awaiting approval
-- or paused are left alone. The app creates a blast as a draft, writes every
-- recipient row, and switches the campaign to sending or scheduled in one
-- update. Cancelled campaigns are still claimed, so the sender can close their
-- leftover rows as cancelled, as before.
--
-- Rows that are not part of a campaign are claimed exactly as before.
-- Changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION claim_scheduled_messages(p_limit INTEGER)
RETURNS SETOF scheduled_messages
LANGUAGE sql
AS $$
  UPDATE scheduled_messages s
  SET status = 'processing',
      attempts = s.attempts + 1,
      last_attempt_at = now(),
      updated_at = now()
  WHERE s.id IN (
    SELECT q.id FROM scheduled_messages q
    WHERE q.status = 'pending'
      AND q.message_type = 'email'
      AND (q.scheduled_for IS NULL OR q.scheduled_for <= now())
      AND NOT EXISTS (
        SELECT 1 FROM messaging_campaigns c
        WHERE q.related_entity_type = 'campaign'
          AND c.id = q.related_entity_id
          AND c.status IN ('draft', 'pending_approval', 'paused')
      )
    ORDER BY q.scheduled_for NULLS FIRST, q.created_at
    LIMIT p_limit
    FOR UPDATE OF q SKIP LOCKED
  )
  RETURNING s.*;
$$;

REVOKE ALL ON FUNCTION claim_scheduled_messages(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_scheduled_messages(INTEGER) TO service_role;

COMMIT;

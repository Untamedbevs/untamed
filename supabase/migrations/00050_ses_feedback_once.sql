-- ============================================================================
-- Untamed Beverages - each SES notification is recorded once
--
-- Amazon SNS delivers a notification at least once, and again whenever our
-- endpoint does not answer 200. The audit table had nothing to tell a repeat
-- from a new message, so the webhook could only (a) process repeats again, or
-- (b) always answer 200, which is what it did: a bounce or complaint whose
-- suppression failed to save was acknowledged and never retried.
--
-- With the SNS MessageId stored and unique, the webhook can answer "failed,
-- send it again" when it could not apply a notification, and recognise the
-- retry (and any plain duplicate) when it arrives.
--
-- Adds a nullable column and a partial unique index. Existing rows keep NULL
-- and are unaffected. Safe to re-run.
-- ============================================================================

BEGIN;

ALTER TABLE email_webhook_events
  ADD COLUMN IF NOT EXISTS sns_message_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_webhook_events_sns_message
  ON email_webhook_events (sns_message_id)
  WHERE sns_message_id IS NOT NULL;

COMMIT;

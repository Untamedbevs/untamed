-- ============================================================================
-- Untamed Beverages - "sent to Meta" means sent
--
-- loyalty_orders.meta_purchase_sent_at was doing two jobs. It was written
-- BEFORE the Purchase event was sent to Meta, as the claim that stops two
-- callers sending the same order, and it was also the record that the event
-- had gone. If the send then timed out, threw, or the function stopped, the
-- claim stayed and the order looked sent forever. Ad reporting was short by
-- those purchases and nothing retried them.
--
-- Two new columns separate the jobs:
--   meta_purchase_claimed_at  a short lease: "someone is sending this now".
--                             It is cleared on failure and simply expires if
--                             the sender dies, so the sweep picks the order up.
--   meta_purchase_result      what finally happened: 'sent', or why it was
--                             closed without sending ('too_old', 'no_value').
-- meta_purchase_sent_at is now written only when the outcome is final.
--
-- Meta de-duplicates on the event id (purchase:<sale id>), so an event that
-- did reach Meta before a timeout is not counted twice when it is retried.
--
-- Existing rows are not changed: what is already marked sent stays so. (84 of
-- the 166 live orders carry a "sent" time equal to their creation time from
-- the original backfill in 00027; they are older than Meta's 7-day window and
-- could not be sent now in any case.)
--
-- Adds two nullable columns. Safe to re-run.
-- ============================================================================

BEGIN;

ALTER TABLE loyalty_orders
  ADD COLUMN IF NOT EXISTS meta_purchase_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS meta_purchase_result TEXT;

COMMENT ON COLUMN loyalty_orders.meta_purchase_claimed_at IS
  'Lease while the Meta Purchase event is being sent; expires after 10 minutes.';
COMMENT ON COLUMN loyalty_orders.meta_purchase_result IS
  'Final outcome of the Meta Purchase event: sent, too_old or no_value.';

COMMIT;

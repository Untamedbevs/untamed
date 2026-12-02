-- Browser context for the Meta CAPI Purchase event on AccelPay orders.
-- Captured client-side at `bc-sale` (the order webhook has no browser context)
-- so the server Purchase can carry Meta's click/browser ids.

ALTER TABLE loyalty_order_attributions
  ADD COLUMN IF NOT EXISTS fbp TEXT,
  ADD COLUMN IF NOT EXISTS fbc TEXT,
  ADD COLUMN IF NOT EXISTS client_ip TEXT,
  ADD COLUMN IF NOT EXISTS client_user_agent TEXT,
  ADD COLUMN IF NOT EXISTS event_source_url TEXT;

-- Claim flag so the Purchase is sent exactly once, whichever path (client
-- attribution, order webhook, reconcile cron) gets there first.
-- Orders before this migration were already reported (or predate CAPI).
-- Replay guard (added 2026-12): the backfill runs only when the column is
-- being added. Run again later, it would mark every purchase not yet sent to
-- Meta as sent, and those would never be sent.
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'loyalty_orders' AND column_name = 'meta_purchase_sent_at'
  ) THEN
    ALTER TABLE loyalty_orders ADD COLUMN meta_purchase_sent_at TIMESTAMPTZ;
    UPDATE loyalty_orders SET meta_purchase_sent_at = created_at;
  END IF;
END
$guard$;

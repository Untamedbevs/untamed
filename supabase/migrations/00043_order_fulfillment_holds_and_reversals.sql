-- ============================================================================
-- Untamed Beverages - order fulfillment, held points and reversals
--
-- 1. Fulfillment. AccelPay's shipment events name the RETAILER sale, not the
--    brand sale loyalty_orders is keyed on, so no shipment event has ever
--    matched an order (0 of 482) and most orders have read "processing" since
--    June. Orders now carry their retailer sale ids, shipments get their own
--    table (one order can ship in several boxes), and each order gets a
--    fulfillment status summarising its shipments.
--
-- 2. Held points. An order can be saved with its points held instead of
--    credited (ship-to state not eligible for purchase points, state unknown,
--    trade account, cancelled). loyalty_orders.points_hold_reason (00028) has
--    been there for this; loyalty_award_order now honours it, and staff can
--    release a hold. The eligibility holds are set only when the app is
--    configured to (REWARDS_ELIGIBILITY_ENFORCED, off by default). An order
--    that is already cancelled when it is saved (by its sale status, or
--    because every one of its retailer sales was cancelled) is held as
--    'cancelled' and never credited. A cancelled order's hold cannot be
--    released.
--
-- 3. Reversals. loyalty_reverse_order takes back the points an order earned
--    when it is refunded or cancelled, at most once, never below zero. Nothing
--    calls it automatically unless ORDERS_REVERSE_POINTS_ON_REFUND is on.
--
-- Backfill (bottom of the file): retailer sale ids and ship-to state from each
-- order's stored payload, and shipments from the stored webhook events. It
-- reads and derives; it never changes points, balances or the ledger. Stored
-- events may have been accepted without authentication, so the backfill never
-- applies a cancellation from them (those stay in webhook_events for staff)
-- nor a time later than the event was received.
--
-- Safe to re-run: every statement is IF NOT EXISTS / CREATE OR REPLACE /
-- guarded, and the backfill only fills what is still empty.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Columns on loyalty_orders
-- ----------------------------------------------------------------------------
ALTER TABLE loyalty_orders
  ADD COLUMN IF NOT EXISTS retailer_sale_ids BIGINT[] NOT NULL DEFAULT '{}',
  -- Summary of the order's shipments (see loyalty_refresh_order_fulfillment).
  ADD COLUMN IF NOT EXISTS fulfillment_status TEXT,
  ADD COLUMN IF NOT EXISTS fulfillment_updated_at TIMESTAMPTZ,
  -- Set when AccelPay reports the sale, or every shipment, cancelled or refunded.
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  -- Points taken back by loyalty_reverse_order (may be less than the order
  -- earned, when the member had already spent some).
  ADD COLUMN IF NOT EXISTS points_reversed INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS points_reversed_at TIMESTAMPTZ,
  -- Staff-facing trail of what happened to this order's points (a released
  -- hold, why it was reversed).
  ADD COLUMN IF NOT EXISTS points_note TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'loyalty_orders_points_reversed_check'
      AND conrelid = 'public.loyalty_orders'::regclass
  ) THEN
    ALTER TABLE loyalty_orders
      ADD CONSTRAINT loyalty_orders_points_reversed_check CHECK (points_reversed >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_loyalty_orders_retailer_sale_ids
  ON loyalty_orders USING GIN (retailer_sale_ids);

CREATE INDEX IF NOT EXISTS idx_loyalty_orders_held
  ON loyalty_orders (created_at DESC)
  WHERE points_hold_reason IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Shipments
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS loyalty_order_shipments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- AccelPay's id for the shipment (the event's top-level `id`).
  accelpay_shipment_id BIGINT NOT NULL UNIQUE,
  -- AccelPay's retailer sale id (the event's `saleId`).
  retailer_sale_id BIGINT NOT NULL,
  -- NULL while the order has not been recorded yet; filled in when it is.
  order_id UUID REFERENCES loyalty_orders(id) ON DELETE CASCADE,
  status TEXT,
  cancelled BOOLEAN NOT NULL DEFAULT false,
  carrier TEXT,
  tracking_number TEXT,
  tracking_link TEXT,
  -- AccelPay's own `updatedAt`, used to ignore deliveries that arrive out of order.
  shipment_updated_at TIMESTAMPTZ,
  raw_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_loyalty_order_shipments_order
  ON loyalty_order_shipments (order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_loyalty_order_shipments_retailer_sale
  ON loyalty_order_shipments (retailer_sale_id);

ALTER TABLE loyalty_order_shipments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE loyalty_order_shipments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE loyalty_order_shipments TO authenticated;

DROP POLICY IF EXISTS "Non-limited staff can read order shipments" ON loyalty_order_shipments;
CREATE POLICY "Non-limited staff can read order shipments"
  ON loyalty_order_shipments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  );

DROP POLICY IF EXISTS "End users can read own order shipments" ON loyalty_order_shipments;
CREATE POLICY "End users can read own order shipments"
  ON loyalty_order_shipments FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM loyalty_orders o
      JOIN loyalty_members m ON m.id = o.member_id
      WHERE o.id = loyalty_order_shipments.order_id
        AND m.auth_user_id = auth.uid()
    )
  );

-- ----------------------------------------------------------------------------
-- 3. Helpers
-- ----------------------------------------------------------------------------

-- AccelPay timestamps are unix seconds (occasionally milliseconds, and 0 when
-- unset). Returns NULL for anything that is not a plausible time.
CREATE OR REPLACE FUNCTION loyalty_epoch_to_timestamptz(p_value TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_n NUMERIC;
BEGIN
  IF p_value IS NULL OR p_value !~ '^[0-9]+(\.[0-9]+)?$' THEN
    RETURN NULL;
  END IF;
  v_n := p_value::NUMERIC;
  IF v_n <= 0 THEN
    RETURN NULL;
  END IF;
  IF v_n >= 100000000000 THEN
    v_n := v_n / 1000;
  END IF;
  -- 2000-01-01 .. 2100-01-01
  IF v_n < 946684800 OR v_n > 4102444800 THEN
    RETURN NULL;
  END IF;
  RETURN to_timestamp(v_n::DOUBLE PRECISION);
END;
$$;

-- How far along a shipment is. An unknown status sits between "label created"
-- and "in transit", so a status AccelPay adds later never reads as delivered.
CREATE OR REPLACE FUNCTION loyalty_shipment_rank(p_status TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE lower(btrim(COALESCE(p_status, '')))
    WHEN 'delivered' THEN 50
    WHEN 'delivery_attempt' THEN 40
    WHEN 'out_for_delivery' THEN 30
    WHEN 'in_transit' THEN 20
    WHEN 'info_received' THEN 10
    WHEN 'processed' THEN 10
    ELSE 15
  END
$$;

-- Recompute an order's fulfillment summary from its shipments: the status of
-- the live shipment that is least far along (so "delivered" means every box
-- arrived). When every shipment heard of is cancelled, 'cancelled' only if
-- each of the order's retailer sales has a shipment: one retailer cancelling
-- says nothing about another that has not shipped yet ('partly_cancelled').
-- Returns the new status; leaves the order alone when it has no shipments.
CREATE OR REPLACE FUNCTION loyalty_refresh_order_fulfillment(p_order_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total INTEGER;
  v_live INTEGER;
  v_status TEXT;
  v_updated TIMESTAMPTZ;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE NOT s.cancelled), max(COALESCE(s.shipment_updated_at, s.updated_at))
    INTO v_total, v_live, v_updated
  FROM loyalty_order_shipments s
  WHERE s.order_id = p_order_id;

  IF v_total = 0 THEN
    RETURN NULL;
  END IF;

  IF v_live = 0 THEN
    IF EXISTS (
      SELECT 1
      FROM loyalty_orders o, unnest(o.retailer_sale_ids) AS r(retailer_sale_id)
      WHERE o.id = p_order_id
        AND NOT EXISTS (
          SELECT 1 FROM loyalty_order_shipments s
          WHERE s.order_id = p_order_id AND s.retailer_sale_id = r.retailer_sale_id
        )
    ) THEN
      v_status := 'partly_cancelled';
    ELSE
      v_status := 'cancelled';
    END IF;
  ELSE
    SELECT COALESCE(NULLIF(lower(btrim(s.status)), ''), 'unknown') INTO v_status
    FROM loyalty_order_shipments s
    WHERE s.order_id = p_order_id AND NOT s.cancelled
    ORDER BY loyalty_shipment_rank(s.status) ASC, COALESCE(s.shipment_updated_at, s.updated_at) DESC
    LIMIT 1;
  END IF;

  UPDATE loyalty_orders
  SET fulfillment_status = v_status,
      fulfillment_updated_at = v_updated
  WHERE id = p_order_id
    AND (fulfillment_status IS DISTINCT FROM v_status OR fulfillment_updated_at IS DISTINCT FROM v_updated);

  RETURN v_status;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Shipment events
-- ----------------------------------------------------------------------------

-- Save one shipment event and update its order. p_shipment holds
-- loyalty_order_shipments columns. A delivery older than what is stored is
-- ignored ('stale'). result is 'recorded' (order found), 'unmatched' (saved,
-- no order yet) or 'stale'. all_cancelled says whether the order is now
-- cancelled: every retailer sale heard from, and every shipment cancelled.
CREATE OR REPLACE FUNCTION loyalty_record_shipment(p_shipment JSONB)
RETURNS TABLE (result TEXT, order_id UUID, fulfillment_status TEXT, all_cancelled BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_in loyalty_order_shipments%ROWTYPE;
  v_existing loyalty_order_shipments%ROWTYPE;
  v_order_id UUID;
  v_status TEXT;
BEGIN
  v_in := jsonb_populate_record(NULL::loyalty_order_shipments, p_shipment);
  IF v_in.accelpay_shipment_id IS NULL OR v_in.retailer_sale_id IS NULL THEN
    RAISE EXCEPTION 'a shipment needs accelpay_shipment_id and retailer_sale_id'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The order this retailer sale belongs to, locked so two events for the
  -- same order take turns.
  SELECT o.id INTO v_order_id
  FROM loyalty_orders o
  WHERE o.retailer_sale_ids @> ARRAY[v_in.retailer_sale_id]
  ORDER BY o.created_at
  LIMIT 1
  FOR UPDATE;

  SELECT * INTO v_existing
  FROM loyalty_order_shipments s
  WHERE s.accelpay_shipment_id = v_in.accelpay_shipment_id
  FOR UPDATE;

  IF FOUND
     AND v_existing.shipment_updated_at IS NOT NULL
     AND v_in.shipment_updated_at IS NOT NULL
     AND v_in.shipment_updated_at < v_existing.shipment_updated_at THEN
    RETURN QUERY
      SELECT 'stale'::TEXT, v_existing.order_id,
        (SELECT o.fulfillment_status FROM loyalty_orders o WHERE o.id = v_existing.order_id),
        false;
    RETURN;
  END IF;

  INSERT INTO loyalty_order_shipments AS s (
    accelpay_shipment_id, retailer_sale_id, order_id, status, cancelled, carrier,
    tracking_number, tracking_link, shipment_updated_at, raw_payload
  )
  VALUES (
    v_in.accelpay_shipment_id, v_in.retailer_sale_id, v_order_id, v_in.status,
    COALESCE(v_in.cancelled, false), v_in.carrier, v_in.tracking_number, v_in.tracking_link,
    v_in.shipment_updated_at, v_in.raw_payload
  )
  ON CONFLICT (accelpay_shipment_id) DO UPDATE
  SET retailer_sale_id = EXCLUDED.retailer_sale_id,
      order_id = COALESCE(EXCLUDED.order_id, s.order_id),
      status = COALESCE(EXCLUDED.status, s.status),
      -- A cancelled shipment stays cancelled.
      cancelled = s.cancelled OR EXCLUDED.cancelled,
      carrier = COALESCE(EXCLUDED.carrier, s.carrier),
      tracking_number = COALESCE(EXCLUDED.tracking_number, s.tracking_number),
      tracking_link = COALESCE(EXCLUDED.tracking_link, s.tracking_link),
      shipment_updated_at = COALESCE(EXCLUDED.shipment_updated_at, s.shipment_updated_at),
      raw_payload = COALESCE(EXCLUDED.raw_payload, s.raw_payload),
      updated_at = now();

  IF v_order_id IS NULL THEN
    RETURN QUERY SELECT 'unmatched'::TEXT, NULL::UUID, NULL::TEXT, false;
    RETURN;
  END IF;

  v_status := loyalty_refresh_order_fulfillment(v_order_id);
  RETURN QUERY SELECT 'recorded'::TEXT, v_order_id, v_status, (v_status = 'cancelled');
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Crediting honours holds
-- ----------------------------------------------------------------------------

-- As 00032, plus: an order whose points are held is linked to the member but
-- earns nothing until the hold is released.
CREATE OR REPLACE FUNCTION loyalty_award_order(p_order_id UUID, p_member_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order loyalty_orders%ROWTYPE;
  v_points INTEGER := 0;
BEGIN
  SELECT * INTO v_order FROM loyalty_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.points_claimed THEN
    RETURN 0;
  END IF;
  IF v_order.member_id IS NOT NULL AND v_order.member_id <> p_member_id THEN
    RETURN 0;
  END IF;

  IF v_order.points_hold_reason IS NOT NULL THEN
    UPDATE loyalty_orders SET member_id = p_member_id
    WHERE id = p_order_id AND member_id IS NULL;
    RETURN 0;
  END IF;

  IF v_order.points_awarded > 0 AND NOT EXISTS (
    SELECT 1 FROM loyalty_transactions t
    WHERE t.order_id = p_order_id AND t.type = 'online_order'
  ) THEN
    v_points := v_order.points_awarded;
    PERFORM loyalty_apply_points(
      p_member_id, v_points, 'online_order',
      format('Online order (+%s pts)', v_points), p_order_id
    );
  END IF;

  UPDATE loyalty_orders
  SET member_id = p_member_id, points_claimed = true
  WHERE id = p_order_id;

  RETURN v_points;
END;
$$;

-- As 00032, plus: p_order may carry ship_state, retailer_sale_ids and
-- points_hold_reason. A new order saved with a hold reason returns 'held' and
-- earns nothing. A retry never clears a hold (only staff release one), and
-- fills in the ship state and retailer sale ids when the saved order lacks
-- them. Shipment events that arrived before the order are attached to it;
-- when they show the order cancelled, an order not yet credited is held as
-- 'cancelled' instead.
CREATE OR REPLACE FUNCTION loyalty_credit_online_order(p_order JSONB, p_member_id UUID)
RETURNS TABLE (result TEXT, order_id UUID, points INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_in loyalty_orders%ROWTYPE;
  v_order_id UUID;
  v_points INTEGER;
  v_hold TEXT;
  v_awarded INTEGER;
  v_new BOOLEAN := false;
BEGIN
  v_in := jsonb_populate_record(NULL::loyalty_orders, p_order);
  v_hold := NULLIF(btrim(COALESCE(v_in.points_hold_reason, '')), '');

  INSERT INTO loyalty_orders (
    accelpay_sale_id, member_id, email, status, subtotal_cents, total_cents,
    tax_cents, delivery_cents, discount_cents, pack_count, points_awarded,
    points_claimed, items, raw_payload, ship_state, retailer_sale_ids, points_hold_reason
  )
  VALUES (
    v_in.accelpay_sale_id, p_member_id, v_in.email, v_in.status,
    COALESCE(v_in.subtotal_cents, 0), COALESCE(v_in.total_cents, 0), COALESCE(v_in.tax_cents, 0),
    COALESCE(v_in.delivery_cents, 0), COALESCE(v_in.discount_cents, 0), COALESCE(v_in.pack_count, 0),
    COALESCE(v_in.points_awarded, 0), false, v_in.items, v_in.raw_payload,
    v_in.ship_state, COALESCE(v_in.retailer_sale_ids, '{}'), v_hold
  )
  ON CONFLICT (accelpay_sale_id) DO NOTHING
  RETURNING id, points_awarded INTO v_order_id, v_points;

  IF v_order_id IS NOT NULL THEN
    v_new := true;
  ELSE
    SELECT o.id INTO v_order_id
    FROM loyalty_orders o
    WHERE o.accelpay_sale_id = v_in.accelpay_sale_id
    FOR UPDATE;

    UPDATE loyalty_orders o
    SET ship_state = COALESCE(o.ship_state, v_in.ship_state),
        retailer_sale_ids = CASE
          WHEN o.retailer_sale_ids = '{}' THEN COALESCE(v_in.retailer_sale_ids, '{}')
          ELSE o.retailer_sale_ids
        END,
        -- An unclaimed order with no hold yet takes this delivery's decision.
        points_hold_reason = CASE
          WHEN o.points_claimed THEN o.points_hold_reason
          ELSE COALESCE(o.points_hold_reason, v_hold)
        END
    WHERE o.id = v_order_id;
  END IF;

  -- Shipment events can arrive before the order they belong to.
  IF EXISTS (
    SELECT 1 FROM loyalty_order_shipments s
    JOIN loyalty_orders o ON o.id = v_order_id
    WHERE s.order_id IS NULL AND s.retailer_sale_id = ANY (o.retailer_sale_ids)
  ) THEN
    UPDATE loyalty_order_shipments s
    SET order_id = v_order_id, updated_at = now()
    FROM loyalty_orders o
    WHERE o.id = v_order_id AND s.order_id IS NULL AND s.retailer_sale_id = ANY (o.retailer_sale_ids);
    PERFORM loyalty_refresh_order_fulfillment(v_order_id);
  END IF;

  -- Every retailer sale of this order was cancelled: if it has not earned
  -- yet, it never does.
  IF EXISTS (
    SELECT 1 FROM loyalty_orders o
    WHERE o.id = v_order_id AND o.fulfillment_status = 'cancelled' AND NOT o.points_claimed
  ) THEN
    UPDATE loyalty_orders o
    SET points_hold_reason = COALESCE(o.points_hold_reason, 'cancelled')
    WHERE o.id = v_order_id;
    v_hold := COALESCE(v_hold, 'cancelled');
  END IF;

  IF v_new THEN
    IF v_hold IS NOT NULL THEN
      RETURN QUERY SELECT 'held'::TEXT, v_order_id, 0;
    ELSIF p_member_id IS NOT NULL AND v_points > 0 THEN
      RETURN QUERY SELECT 'credited'::TEXT, v_order_id, loyalty_award_order(v_order_id, p_member_id);
    ELSE
      RETURN QUERY SELECT 'pending'::TEXT, v_order_id, v_points;
    END IF;
    RETURN;
  END IF;

  IF p_member_id IS NOT NULL THEN
    v_awarded := loyalty_award_order(v_order_id, p_member_id);
    IF v_awarded > 0 THEN
      RETURN QUERY SELECT 'credited'::TEXT, v_order_id, v_awarded;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT 'duplicate'::TEXT, v_order_id, 0;
END;
$$;

-- Release a held order: clear the hold and credit it if it has a member.
-- result is 'credited', 'pending' (no member yet; credited when they sign
-- in), 'not_held', 'already_credited', 'cancelled' (a cancelled or reversed
-- order stays held) or 'not_found'.
CREATE OR REPLACE FUNCTION loyalty_release_order_hold(p_order_id UUID, p_staff_id UUID)
RETURNS TABLE (result TEXT, points INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_order loyalty_orders%ROWTYPE;
  v_awarded INTEGER;
BEGIN
  SELECT * INTO v_order FROM loyalty_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, 0;
    RETURN;
  END IF;
  IF v_order.points_claimed THEN
    RETURN QUERY SELECT 'already_credited'::TEXT, 0;
    RETURN;
  END IF;
  IF v_order.cancelled_at IS NOT NULL OR v_order.points_reversed_at IS NOT NULL
     OR v_order.points_hold_reason = 'cancelled' THEN
    RETURN QUERY SELECT 'cancelled'::TEXT, 0;
    RETURN;
  END IF;
  IF v_order.points_hold_reason IS NULL THEN
    RETURN QUERY SELECT 'not_held'::TEXT, 0;
    RETURN;
  END IF;

  UPDATE loyalty_orders
  SET points_hold_reason = NULL,
      points_note = COALESCE(points_note, '') ||
        format('[hold "%s" released by staff %s at %s] ', v_order.points_hold_reason, COALESCE(p_staff_id::TEXT, 'unknown'), now())
  WHERE id = p_order_id;

  IF v_order.member_id IS NULL OR v_order.points_awarded <= 0 THEN
    RETURN QUERY SELECT 'pending'::TEXT, v_order.points_awarded;
    RETURN;
  END IF;

  v_awarded := loyalty_award_order(p_order_id, v_order.member_id);
  RETURN QUERY SELECT 'credited'::TEXT, v_awarded;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Reversals
-- ----------------------------------------------------------------------------

-- Take back the points an order earned (refund or cancellation). Runs at most
-- once per order. The balance never goes below zero: when the member has
-- already spent some of the points, what is left is taken and the rest is
-- returned as `shortfall`. An order that was never credited is held instead,
-- so it cannot be credited later. result is 'reversed', 'held',
-- 'already_reversed' or 'not_found'.
CREATE OR REPLACE FUNCTION loyalty_reverse_order(
  p_order_id UUID,
  p_reason TEXT,
  p_staff_id UUID DEFAULT NULL
)
RETURNS TABLE (result TEXT, reversed INTEGER, shortfall INTEGER, new_balance INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_order loyalty_orders%ROWTYPE;
  v_credited INTEGER;
  v_balance INTEGER;
  v_take INTEGER;
  v_note TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  SELECT * INTO v_order FROM loyalty_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, 0, 0, NULL::INTEGER;
    RETURN;
  END IF;
  IF v_order.points_reversed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'already_reversed'::TEXT, 0, 0, NULL::INTEGER;
    RETURN;
  END IF;

  -- What this order actually put in the ledger (0 if it was never credited).
  SELECT COALESCE(sum(t.points), 0)::INTEGER INTO v_credited
  FROM loyalty_transactions t
  WHERE t.order_id = p_order_id AND t.type = 'online_order';

  IF v_credited <= 0 OR v_order.member_id IS NULL THEN
    UPDATE loyalty_orders
    SET points_hold_reason = COALESCE(points_hold_reason, 'cancelled'),
        points_reversed_at = now(),
        points_note = COALESCE(points_note, '') || COALESCE(v_note, 'reversed')
    WHERE id = p_order_id;
    RETURN QUERY SELECT 'held'::TEXT, 0, 0, NULL::INTEGER;
    RETURN;
  END IF;

  SELECT COALESCE(m.points_balance, 0) INTO v_balance
  FROM loyalty_members m
  WHERE m.id = v_order.member_id
  FOR UPDATE;

  v_take := LEAST(v_credited, GREATEST(v_balance, 0));

  IF v_take > 0 THEN
    SELECT a.new_balance INTO v_balance
    FROM loyalty_apply_points(
      v_order.member_id, -v_take, 'reversal',
      format('Order #%s refunded or cancelled (-%s pts)', v_order.accelpay_sale_id, v_take),
      p_order_id, NULL, p_staff_id
    ) AS a;
  END IF;

  UPDATE loyalty_orders
  SET points_reversed = v_take,
      points_reversed_at = now(),
      points_note = COALESCE(points_note, '') || COALESCE(v_note, 'reversed')
  WHERE id = p_order_id;

  RETURN QUERY SELECT 'reversed'::TEXT, v_take, v_credited - v_take, v_balance;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. Service role only
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION loyalty_epoch_to_timestamptz(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_shipment_rank(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_refresh_order_fulfillment(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_record_shipment(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_award_order(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_credit_online_order(JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_release_order_hold(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION loyalty_reverse_order(UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION loyalty_epoch_to_timestamptz(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_shipment_rank(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_refresh_order_fulfillment(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_record_shipment(JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_award_order(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_credit_online_order(JSONB, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_release_order_hold(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION loyalty_reverse_order(UUID, TEXT, UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 8. Backfill from what is already stored. No points change.
-- ----------------------------------------------------------------------------

-- Retailer sale ids, from each order's stored AccelPay payload.
UPDATE loyalty_orders o
SET retailer_sale_ids = s.ids
FROM (
  SELECT o2.id, array_agg(DISTINCT (r.value->>'id')::BIGINT) AS ids
  FROM loyalty_orders o2
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(o2.raw_payload->'retailerSales') = 'array'
      THEN o2.raw_payload->'retailerSales' ELSE '[]'::jsonb END
  ) AS r(value)
  WHERE (r.value->>'id') ~ '^[0-9]{1,18}$'
  GROUP BY o2.id
) s
WHERE o.id = s.id
  AND o.retailer_sale_ids = '{}';

-- Ship-to state (AccelPay calls it `province`), US orders only.
UPDATE loyalty_orders o
SET ship_state = upper(btrim(o.raw_payload->'shippingDetail'->>'province'))
WHERE o.ship_state IS NULL
  AND upper(btrim(COALESCE(o.raw_payload->'shippingDetail'->>'province', ''))) ~ '^[A-Z]{2}$'
  AND upper(btrim(COALESCE(o.raw_payload->'shippingDetail'->>'country', 'US'))) IN ('US', 'USA');

-- Shipments, from the stored fulfillment webhook events: the newest event for
-- each shipment. Shipments already present are left as they are.
--
-- These events may have been accepted without authentication (before this
-- branch, a delivery was accepted unauthenticated while
-- ACCELPAY_WEBHOOK_SECRET was unset; deliveries the app now accepts that way
-- are stored under the source 'untamed-order-fulfillment:unverified' and are
-- not read here). So a shipment whose newest event is a cancellation is left
-- out, for staff to check, and an event's time is never taken as later than
-- when it was received, so a forged future time cannot make later real
-- updates look stale.
INSERT INTO loyalty_order_shipments (
  accelpay_shipment_id, retailer_sale_id, order_id, status, cancelled, carrier,
  tracking_number, tracking_link, shipment_updated_at, raw_payload
)
SELECT
  latest.accelpay_shipment_id, latest.retailer_sale_id, latest.order_id, latest.status, false,
  latest.carrier, latest.tracking_number, latest.tracking_link, latest.shipment_updated_at, latest.payload
FROM (
  SELECT DISTINCT ON ((e.payload->>'id')::BIGINT)
    (e.payload->>'id')::BIGINT AS accelpay_shipment_id,
    (e.payload->>'saleId')::BIGINT AS retailer_sale_id,
    (
      SELECT o.id FROM loyalty_orders o
      WHERE o.retailer_sale_ids @> ARRAY[(e.payload->>'saleId')::BIGINT]
      ORDER BY o.created_at
      LIMIT 1
    ) AS order_id,
    NULLIF(btrim(COALESCE(e.payload->>'status', '')), '') AS status,
    (e.payload->>'cancelled') = 'true' AS cancelled,
    NULLIF(btrim(COALESCE(e.payload->>'carrier', '')), '') AS carrier,
    NULLIF(btrim(COALESCE(e.payload->>'trackingNumber', '')), '') AS tracking_number,
    NULLIF(btrim(COALESCE(e.payload->>'trackingLink', '')), '') AS tracking_link,
    CASE
      WHEN loyalty_epoch_to_timestamptz(e.payload->>'updatedAt') > e.received_at THEN e.received_at
      ELSE loyalty_epoch_to_timestamptz(e.payload->>'updatedAt')
    END AS shipment_updated_at,
    e.payload
  FROM webhook_events e
  WHERE e.source = 'untamed-order-fulfillment'
    AND jsonb_typeof(e.payload) = 'object'
    AND (e.payload->>'id') ~ '^[0-9]{1,18}$'
    AND (e.payload->>'saleId') ~ '^[0-9]{1,18}$'
    AND (
      e.payload ? 'carrier'
      OR e.payload ? 'trackingNumber'
      OR jsonb_typeof(e.payload->'history') = 'array'
    )
  ORDER BY
    (e.payload->>'id')::BIGINT,
    CASE
      WHEN loyalty_epoch_to_timestamptz(e.payload->>'updatedAt') > e.received_at THEN e.received_at
      ELSE loyalty_epoch_to_timestamptz(e.payload->>'updatedAt')
    END DESC NULLS LAST,
    e.received_at DESC
) latest
WHERE latest.cancelled IS NOT TRUE
ON CONFLICT (accelpay_shipment_id) DO NOTHING;

-- Attach shipments saved before their order had its retailer sale ids.
UPDATE loyalty_order_shipments s
SET order_id = o.id, updated_at = now()
FROM loyalty_orders o
WHERE s.order_id IS NULL
  AND o.retailer_sale_ids @> ARRAY[s.retailer_sale_id];

-- Fulfillment summary for every order that has shipments.
DO $$
DECLARE
  v_order_id UUID;
BEGIN
  FOR v_order_id IN
    SELECT DISTINCT s.order_id FROM loyalty_order_shipments s WHERE s.order_id IS NOT NULL
  LOOP
    PERFORM loyalty_refresh_order_fulfillment(v_order_id);
  END LOOP;
END $$;

COMMIT;

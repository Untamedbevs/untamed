-- ============================================================================
-- Untamed Beverages - policy cleanup, atomic counters, case-insensitive emails
--
-- 1. Two leftover RLS policies let any non-limited staff member UPDATE
--    loyalty_redemptions and loyalty_receipts straight from the browser API,
--    bypassing the locked points functions (a redemption could be marked
--    cancelled without its refund, a receipt approved without its points).
--    The app has not used them since 00032: staff changes go through the
--    service role and loyalty_cancel_redemption / loyalty_review_receipt.
--
-- 2. Members could read admin_notes on their own redemptions and receipts
--    through the browser API (RLS hides rows, not columns). The signed-in
--    role now gets column-level SELECT on everything except admin_notes, and
--    no write privilege at all. The app reads these tables with the service
--    role and decides what a member sees.
--
-- 3. Counters that were read and then written back (so two requests at once
--    lost one) get atomic increments: visitor session counts (the function
--    the app has always called did not exist) and referral counters.
--
-- 4. Duplicate protection the app only did in code: one member per email
--    whatever its capitalisation, and one referral event per referred person
--    (or per sale, for a paid conversion). Each index is created only if the
--    existing rows already satisfy it; otherwise it is skipped with a NOTICE
--    and nothing fails.
--
-- Changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Leftover staff UPDATE policies
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Non-limited staff can update loyalty redemptions" ON loyalty_redemptions;
DROP POLICY IF EXISTS "Non-limited staff can update loyalty receipts" ON loyalty_receipts;

-- ----------------------------------------------------------------------------
-- 2. admin_notes is not readable through the browser API
--
-- Re-run this block after adding a column to either table: column grants are
-- a fixed list, so a new column is invisible to `authenticated` until then.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_table TEXT;
  v_columns TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['loyalty_redemptions', 'loyalty_receipts'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO v_columns
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = v_table AND column_name <> 'admin_notes';

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_table);
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.%I TO authenticated', v_columns, v_table);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Atomic counters
-- ----------------------------------------------------------------------------

-- Called by /api/tracking/session since it was written; it never existed, so
-- visitors.session_count stayed at 1 for every returning visitor.
CREATE OR REPLACE FUNCTION increment_visitor_sessions(visitor_fingerprint TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE visitors
  SET session_count = COALESCE(session_count, 0) + 1,
      last_seen_at = now()
  WHERE fingerprint = visitor_fingerprint;
END;
$$;

REVOKE ALL ON FUNCTION increment_visitor_sessions(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION increment_visitor_sessions(TEXT) TO service_role;

-- Add one to a referral counter. Only the four counters can be named.
CREATE OR REPLACE FUNCTION referral_increment_counter(p_participant_id UUID, p_counter TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_value INTEGER;
BEGIN
  IF p_counter NOT IN ('total_clicks', 'consumer_signups', 'distributor_leads', 'paid_conversions') THEN
    RAISE EXCEPTION 'unknown referral counter %', p_counter
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  EXECUTE format(
    'UPDATE referral_participants SET %1$I = COALESCE(%1$I, 0) + 1 WHERE id = $1 RETURNING %1$I',
    p_counter
  ) INTO v_value USING p_participant_id;

  RETURN v_value;
END;
$$;

REVOKE ALL ON FUNCTION referral_increment_counter(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION referral_increment_counter(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Duplicate protection, created only where the existing rows allow it
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  -- One member per email, whatever its capitalisation. (The app lowercases
  -- every email it stores; this makes the database insist on it too.)
  IF EXISTS (SELECT 1 FROM loyalty_members GROUP BY lower(email) HAVING count(*) > 1) THEN
    RAISE NOTICE 'skipped idx_loyalty_members_email_lower: members exist whose emails differ only by case';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_members_email_lower ON loyalty_members (lower(email));
  END IF;

  -- A referred person signs up through a referrer once.
  IF EXISTS (
    SELECT 1 FROM referral_events
    WHERE event_type = 'consumer_signup' AND referred_email IS NOT NULL
    GROUP BY participant_id, lower(referred_email) HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'skipped idx_referral_events_signup_once: duplicate signup events exist';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_events_signup_once
      ON referral_events (participant_id, lower(referred_email))
      WHERE event_type = 'consumer_signup' AND referred_email IS NOT NULL;
  END IF;

  -- A business inquiry counts for a referrer once.
  IF EXISTS (
    SELECT 1 FROM referral_events
    WHERE event_type = 'distributor_lead' AND referred_email IS NOT NULL
    GROUP BY participant_id, lower(referred_email) HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'skipped idx_referral_events_lead_once: duplicate lead events exist';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_events_lead_once
      ON referral_events (participant_id, lower(referred_email))
      WHERE event_type = 'distributor_lead' AND referred_email IS NOT NULL;
  END IF;

  -- A sale is a paid conversion once (the same friend can buy again: that is
  -- another sale).
  IF EXISTS (
    SELECT 1 FROM referral_events
    WHERE event_type = 'paid_conversion' AND metadata ? 'accelpay_sale_id'
    GROUP BY metadata->>'accelpay_sale_id' HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'skipped idx_referral_events_conversion_once: duplicate conversion events exist';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_events_conversion_once
      ON referral_events ((metadata->>'accelpay_sale_id'))
      WHERE event_type = 'paid_conversion' AND metadata ? 'accelpay_sale_id';
  END IF;
END $$;

COMMIT;

-- ============================================================================
-- Untamed Beverages - a referral is recorded and paid in one step
--
-- Crediting a referral was several separate writes: mark the sale handled (or
-- record the signup), bump the referrer's counter, mark the invite converted,
-- add the points. Each was safe against running twice, but not against
-- stopping partway: the first write is also the "already done" marker, so a
-- function that stopped after it (a timeout, a deploy, a database blip) left
-- the referral recorded as handled with no points, and every later attempt
-- skipped it. The referrer silently lost the reward.
--
-- These two functions do all of it in one transaction. A referral is either
-- fully settled (event, counter, invite, points within the yearly cap) or not
-- touched at all, in which case the next attempt settles it.
--
-- Checked against the live data on 2026-12-01: none of the 7 sales marked as
-- handled is missing its event, so nothing needs repairing.
--
-- Service role only. Adds functions; changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- A referred friend joined.
-- result: credited | capped | no_member | already | no_participant
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION referral_settle_signup(
  p_participant_id UUID,
  p_referred_email TEXT,
  p_points INTEGER,
  p_cap INTEGER,
  p_description TEXT
)
RETURNS TABLE (result TEXT, points_awarded INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member UUID;
  v_email TEXT := lower(btrim(p_referred_email));
  v_capped BOOLEAN;
BEGIN
  IF v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'referred email is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One settlement at a time per referrer.
  SELECT loyalty_member_id INTO v_member
    FROM referral_participants WHERE id = p_participant_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_participant'::TEXT, 0;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM referral_events
     WHERE participant_id = p_participant_id
       AND event_type = 'consumer_signup'
       AND lower(referred_email) = v_email
  ) THEN
    RETURN QUERY SELECT 'already'::TEXT, 0;
    RETURN;
  END IF;

  INSERT INTO referral_events (participant_id, event_type, referred_email)
  VALUES (p_participant_id, 'consumer_signup', v_email);

  UPDATE referral_participants
     SET consumer_signups = COALESCE(consumer_signups, 0) + 1
   WHERE id = p_participant_id;

  UPDATE referral_invites
     SET status = 'converted', converted_at = now()
   WHERE participant_id = p_participant_id
     AND lower(referred_email) = v_email
     AND invite_type = 'consumer'
     AND status <> 'converted';

  IF v_member IS NULL THEN
    RETURN QUERY SELECT 'no_member'::TEXT, 0;
    RETURN;
  END IF;

  SELECT r.capped INTO v_capped
    FROM loyalty_apply_referral_points(v_member, p_points, 'referral_signup', p_description, p_cap) r;

  IF v_capped THEN
    RETURN QUERY SELECT 'capped'::TEXT, 0;
  ELSE
    RETURN QUERY SELECT 'credited'::TEXT, p_points;
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- A referred friend's paid order.
-- result: credited | capped | tracked | self_referral | no_member | already
-- ("tracked": counted for the referrer, but not a first purchase, so no points)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION referral_settle_conversion(
  p_sale_id BIGINT,
  p_participant_id UUID,
  p_order_id UUID,
  p_buyer_email TEXT,
  p_self_referral BOOLEAN,
  p_first_purchase BOOLEAN,
  p_points INTEGER,
  p_cap INTEGER,
  p_description TEXT
)
RETURNS TABLE (result TEXT, points_awarded INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member UUID;
  v_email TEXT := nullif(lower(btrim(p_buyer_email)), '');
  v_claimed UUID;
  v_capped BOOLEAN;
BEGIN
  SELECT loyalty_member_id INTO v_member
    FROM referral_participants WHERE id = p_participant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'referral participant % not found', p_participant_id USING ERRCODE = 'no_data_found';
  END IF;

  -- The claim and everything it stands for commit together or not at all.
  UPDATE loyalty_order_attributions
     SET conversion_credited = true
   WHERE accelpay_sale_id = p_sale_id
     AND conversion_credited = false
  RETURNING id INTO v_claimed;
  IF v_claimed IS NULL THEN
    RETURN QUERY SELECT 'already'::TEXT, 0;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM referral_events
     WHERE event_type = 'paid_conversion'
       AND metadata->>'accelpay_sale_id' = p_sale_id::TEXT
  ) THEN
    RETURN QUERY SELECT 'already'::TEXT, 0;
    RETURN;
  END IF;

  INSERT INTO referral_events (participant_id, event_type, referred_email, metadata)
  VALUES (
    p_participant_id,
    'paid_conversion',
    v_email,
    jsonb_build_object(
      'accelpay_sale_id', p_sale_id,
      'loyalty_order_id', p_order_id,
      'self_referral', COALESCE(p_self_referral, false)
    )
  );

  -- Buying through your own link is tracked but earns nothing.
  IF COALESCE(p_self_referral, false) THEN
    RETURN QUERY SELECT 'self_referral'::TEXT, 0;
    RETURN;
  END IF;

  UPDATE referral_participants
     SET paid_conversions = COALESCE(paid_conversions, 0) + 1
   WHERE id = p_participant_id;

  IF NOT COALESCE(p_first_purchase, false) THEN
    RETURN QUERY SELECT 'tracked'::TEXT, 0;
    RETURN;
  END IF;
  IF v_member IS NULL THEN
    RETURN QUERY SELECT 'no_member'::TEXT, 0;
    RETURN;
  END IF;

  SELECT r.capped INTO v_capped
    FROM loyalty_apply_referral_points(v_member, p_points, 'referral_purchase', p_description, p_cap) r;

  IF v_capped THEN
    RETURN QUERY SELECT 'capped'::TEXT, 0;
  ELSE
    RETURN QUERY SELECT 'credited'::TEXT, p_points;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION referral_settle_signup(UUID, TEXT, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION referral_settle_signup(UUID, TEXT, INTEGER, INTEGER, TEXT) TO service_role;
REVOKE ALL ON FUNCTION referral_settle_conversion(BIGINT, UUID, UUID, TEXT, BOOLEAN, BOOLEAN, INTEGER, INTEGER, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION referral_settle_conversion(BIGINT, UUID, UUID, TEXT, BOOLEAN, BOOLEAN, INTEGER, INTEGER, TEXT)
  TO service_role;

COMMIT;

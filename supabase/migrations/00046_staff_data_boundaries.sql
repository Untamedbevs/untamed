-- ============================================================================
-- Untamed Beverages - who on staff can read what, in the database itself
--
-- The admin pages and APIs decide per role what a staff member may see
-- (src/lib/auth/resolve-staff.ts, admin-access.ts). These row-level policies
-- are the same rules for anyone who talks to the database's browser API
-- directly with a staff sign-in, where the app's own checks don't apply.
--
-- 1. webhook_events holds the full order payloads AccelPay sends: buyer names,
--    emails, phone numbers and shipping addresses. Every non-limited staff
--    member, full contractors included, could read it. Admins only now. The
--    app itself reads and writes it with the service role, which policies do
--    not restrict.
--
-- 2. Retail and creator leads are people's contact details. Limited
--    contractors could read and update them here although the app's rule is
--    that they don't see contact records. They are now excluded, matching
--    the API change in the same commit.
--
-- Changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Raw webhook payloads: admins only
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Non-limited staff can read webhook events" ON webhook_events;
DROP POLICY IF EXISTS "Admins can read webhook events" ON webhook_events;
CREATE POLICY "Admins can read webhook events"
  ON webhook_events FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role IN ('super_admin', 'admin')
    )
  );

-- ----------------------------------------------------------------------------
-- 2. Leads: not for limited contractors
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Staff can read distributor leads" ON distributor_leads;
DROP POLICY IF EXISTS "Staff can update distributor leads" ON distributor_leads;
DROP POLICY IF EXISTS "Non-limited staff can read distributor leads" ON distributor_leads;
DROP POLICY IF EXISTS "Non-limited staff can update distributor leads" ON distributor_leads;

CREATE POLICY "Non-limited staff can read distributor leads"
  ON distributor_leads FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  );

CREATE POLICY "Non-limited staff can update distributor leads"
  ON distributor_leads FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  );

DROP POLICY IF EXISTS "Staff can read influencer leads" ON influencer_leads;
DROP POLICY IF EXISTS "Staff can update influencer leads" ON influencer_leads;
DROP POLICY IF EXISTS "Non-limited staff can read influencer leads" ON influencer_leads;
DROP POLICY IF EXISTS "Non-limited staff can update influencer leads" ON influencer_leads;

CREATE POLICY "Non-limited staff can read influencer leads"
  ON influencer_leads FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  );

CREATE POLICY "Non-limited staff can update influencer leads"
  ON influencer_leads FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM staff
      WHERE staff.auth_user_id = auth.uid()
        AND staff.is_active = true
        AND staff.role <> 'contractor_limited'
    )
  );

COMMIT;

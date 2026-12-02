-- ============================================================================
-- Untamed Beverages - count a session's page views in one statement
--
-- The page-view beacon read a session's pageview_count, added one in the app
-- and wrote it back. Two page views arriving together (a fast click, a
-- prefetch) both read the same number, so one was lost. The visitor-level
-- counter already had a database function; this adds the same for sessions.
--
-- Analytics only: nothing here touches points, orders or people's records.
-- Service role only. Adds one function; changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION increment_session_pageviews(p_client_session_id TEXT)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE sessions
     SET pageview_count = COALESCE(pageview_count, 0) + 1,
         last_activity_at = now()
   WHERE client_session_id = p_client_session_id
  RETURNING pageview_count;
$$;

REVOKE ALL ON FUNCTION increment_session_pageviews(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION increment_session_pageviews(TEXT) TO service_role;

COMMIT;

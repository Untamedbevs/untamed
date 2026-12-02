-- ============================================================================
-- Untamed Beverages - save an email flow's steps in one transaction
--
-- The step editor replaced a flow's steps with five separate calls: delete the
-- removed ones, move the kept ones out of the way, write the new list, then
-- renumber one row at a time. Any failure in the middle left the flow with
-- steps missing or parked on step numbers in the thousands, and people
-- already in the flow wait on a step NUMBER. Adding a step to a flow that
-- already had one failed that way every time: the bulk write sent new rows
-- (no id) and existing rows (with id) together, and the new ones arrived with
-- a NULL id.
--
-- email_flow_replace_steps does the whole replacement in one statement batch:
-- either the flow ends with exactly the steps it was given, numbered 1..n in
-- the order given, or nothing changes. Steps that keep their id keep their
-- row (and so their link to emails already sent); steps without a known id
-- are inserted; steps not in the list are deleted.
--
-- A live (active) flow sends to real people with nobody pressing send, so the
-- app checks a save differently for a live flow (admins only, content checks)
-- than for a draft. p_expected_status is the status the app checked the save
-- under; here, under the flow's lock, the save goes ahead only if the flow is
-- still in that status, because it can be activated (or paused) in between.
-- Each save also marks the flow changed (email_flows.updated_at), so an
-- activation that checked the old steps is refused instead of switching on
-- steps nobody checked.
--
-- Service role only. Adds one function; changes no data. Safe to re-run.
-- ============================================================================

BEGIN;

-- Earlier drafts of this migration had other arguments.
DROP FUNCTION IF EXISTS email_flow_replace_steps(TEXT, JSONB);
DROP FUNCTION IF EXISTS email_flow_replace_steps(TEXT, JSONB, BOOLEAN);

CREATE OR REPLACE FUNCTION email_flow_replace_steps(p_flow_slug TEXT, p_steps JSONB, p_expected_status TEXT)
RETURNS SETOF email_flow_steps
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_step JSONB;
  v_position INTEGER := 0;
  v_id UUID;
  v_keep UUID[];
  v_status TEXT;
BEGIN
  IF p_steps IS NULL OR jsonb_typeof(p_steps) <> 'array' THEN
    RAISE EXCEPTION 'steps must be a JSON array' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One editor at a time per flow.
  SELECT f.status INTO v_status FROM email_flows f WHERE f.slug = p_flow_slug FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'email flow % not found', p_flow_slug USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status IS DISTINCT FROM p_expected_status THEN
    RAISE EXCEPTION 'email flow % is % now, not %', p_flow_slug, v_status, p_expected_status
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- Marks the flow changed: an activation checked against the old steps fails.
  UPDATE email_flows SET updated_at = clock_timestamp() WHERE slug = p_flow_slug;

  -- Ids in the new list that really are steps of this flow.
  SELECT coalesce(array_agg(e.id), '{}')
    INTO v_keep
    FROM email_flow_steps e
   WHERE e.flow_slug = p_flow_slug
     AND e.id::text IN (SELECT s->>'id' FROM jsonb_array_elements(p_steps) s WHERE s->>'id' IS NOT NULL);

  DELETE FROM email_flow_steps WHERE flow_slug = p_flow_slug AND NOT (id = ANY (v_keep));

  -- Move the kept steps clear of 1..n so renumbering can't collide.
  UPDATE email_flow_steps SET step_order = step_order + 100000 WHERE flow_slug = p_flow_slug;

  FOR v_step IN SELECT * FROM jsonb_array_elements(p_steps) LOOP
    v_position := v_position + 1;
    v_id := NULL;
    IF v_step->>'id' IS NOT NULL THEN
      SELECT e.id INTO v_id FROM email_flow_steps e
       WHERE e.flow_slug = p_flow_slug AND e.id::text = v_step->>'id';
    END IF;

    IF v_id IS NOT NULL THEN
      UPDATE email_flow_steps
         SET step_order = v_position,
             delay_hours = coalesce((v_step->>'delay_hours')::integer, 0),
             subject = coalesce(v_step->>'subject', ''),
             preheader = v_step->>'preheader',
             blocks = coalesce(v_step->'blocks', '[]'::jsonb),
             list_slug = v_step->>'list_slug',
             exit_if = v_step->>'exit_if',
             is_active = coalesce((v_step->>'is_active')::boolean, true)
       WHERE id = v_id;
    ELSE
      INSERT INTO email_flow_steps (flow_slug, step_order, delay_hours, subject, preheader, blocks, list_slug, exit_if, is_active)
      VALUES (
        p_flow_slug,
        v_position,
        coalesce((v_step->>'delay_hours')::integer, 0),
        coalesce(v_step->>'subject', ''),
        v_step->>'preheader',
        coalesce(v_step->'blocks', '[]'::jsonb),
        v_step->>'list_slug',
        v_step->>'exit_if',
        coalesce((v_step->>'is_active')::boolean, true)
      );
    END IF;
  END LOOP;

  RETURN QUERY SELECT * FROM email_flow_steps WHERE flow_slug = p_flow_slug ORDER BY step_order;
END;
$$;

REVOKE ALL ON FUNCTION email_flow_replace_steps(TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION email_flow_replace_steps(TEXT, JSONB, TEXT) TO service_role;

COMMIT;

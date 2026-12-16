-- DEC-023 D17: simple correction of a result without a revert. A corrected
-- field keeps its value in the result row and moves nothing; the previous
-- version stays in visit_task_result_revisions (the snapshot trigger, with
-- the correction reason), and the task log gets one result_corrected event per
-- field (before, after, reason, who), written by the API. In that context the
-- snapshot trigger writes the revision only, not its result_edited event.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.
ALTER TABLE public.task_activity_log
  DROP CONSTRAINT task_activity_log_event_type_check,
  ADD CONSTRAINT task_activity_log_event_type_check CHECK (event_type IN (
    'status_change', 'note_added', 'rescheduled', 'assigned', 'reassigned',
    'call_made', 'priority_changed', 'team_assigned', 'team_changed',
    'lifecycle_skip', 'created', 'result_recorded', 'result_edited',
    'result_reverted', 'result_corrected'
  ));

CREATE OR REPLACE FUNCTION public.snapshot_visit_task_result()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_tx bigint := txid_current();
  v_result public.visit_task_results%ROWTYPE;
  v_open_task_id integer;
  v_previous public.visit_task_result_revisions%ROWTYPE;
  v_revision_id bigint;
  v_revision_no integer;
  v_actor integer;
  v_role text;
BEGIN
  -- A reversal only changes lifecycle metadata. Its dedicated audit event
  -- belongs to the later correction migration, not to result_edited.
  IF TG_OP = 'UPDATE' THEN
    -- The resumable historical link backfill is metadata, not a new result.
    IF NEW.open_task_id IS DISTINCT FROM OLD.open_task_id
       AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
       AND NEW.final_decision IS NOT DISTINCT FROM OLD.final_decision
       AND NEW.reason_code IS NOT DISTINCT FROM OLD.reason_code
       AND NEW.closing_notes IS NOT DISTINCT FROM OLD.closing_notes
       AND NEW.closed_by IS NOT DISTINCT FROM OLD.closed_by
       AND NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at
       AND NEW.reverted_at IS NOT DISTINCT FROM OLD.reverted_at THEN
      RETURN NULL;
    END IF;
    IF NEW.reverted_at IS DISTINCT FROM OLD.reverted_at
       AND NEW.final_decision IS NOT DISTINCT FROM OLD.final_decision
       AND NEW.reason_code IS NOT DISTINCT FROM OLD.reason_code
       AND NEW.closing_notes IS NOT DISTINCT FROM OLD.closing_notes
       AND NEW.closed_by IS NOT DISTINCT FROM OLD.closed_by
       AND NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT * INTO v_result FROM public.visit_task_results WHERE id = NEW.id;
  IF v_result.id IS NULL THEN RETURN NULL; END IF;

  IF EXISTS (
    SELECT 1 FROM public.visit_task_result_revisions
     WHERE visit_task_result_id = v_result.id AND tx_id = v_tx
  ) THEN RETURN NULL; END IF;

  SELECT * INTO v_previous FROM public.visit_task_result_revisions
   WHERE visit_task_result_id = v_result.id
   ORDER BY revision_no DESC LIMIT 1;

  v_revision_no := COALESCE(v_previous.revision_no, 0) + 1;
  v_actor := COALESCE(public.audit_actor_id(), v_result.closed_by);
  v_role := COALESCE(public.audit_setting('actor_role'),
                   CASE WHEN v_actor IS NULL THEN 'system' END);
  v_open_task_id := v_result.open_task_id;
  IF v_open_task_id IS NULL AND v_result.visit_task_id IS NOT NULL THEN
    SELECT vt.source_open_task_id INTO v_open_task_id
      FROM public.visit_tasks vt WHERE vt.id = v_result.visit_task_id;
  END IF;

  INSERT INTO public.visit_task_result_revisions (
    visit_task_id, visit_task_result_id, open_task_id, revision_no,
    final_decision, reason_code, payload, recorded_by, recorded_role,
    edit_reason, tx_id
  ) VALUES (
    v_result.visit_task_id, v_result.id, v_open_task_id, v_revision_no,
    v_result.final_decision, v_result.reason_code,
    public.build_visit_task_result_payload(v_result.id),
    v_actor, v_role,
    CASE WHEN v_revision_no > 1 THEN public.audit_setting('change_reason') END,
    v_tx
  ) RETURNING id INTO v_revision_id;

  -- DEC-023 D17: a simple correction writes its own per-field events.
  IF v_open_task_id IS NOT NULL
     AND public.audit_setting('change_context') IS DISTINCT FROM 'result_correction' THEN
    INSERT INTO public.task_activity_log (
      task_id, event_type, performed_by, role, old_value, new_value,
      reason, reference_id, tx_id, source, context
    ) VALUES (
      v_open_task_id,
      CASE WHEN v_revision_no = 1 THEN 'result_recorded' ELSE 'result_edited' END,
      v_actor, v_role, v_previous.final_decision, v_result.final_decision,
      CASE WHEN v_revision_no > 1 THEN public.audit_setting('change_reason') END,
      v_revision_id, v_tx, 'trigger',
      CASE WHEN v_revision_no > 1 THEN 'result_edit'
           WHEN public.audit_setting('change_context') = 'result_redo' THEN 'result_redo'
           WHEN v_result.execution_channel = 'office' THEN 'office_result'
           WHEN v_result.execution_channel = 'customer_self' THEN 'customer_self_result'
           ELSE 'visit_result' END
    );
  END IF;
  RETURN NULL;
END;
$$;

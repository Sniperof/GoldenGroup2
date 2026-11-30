-- DEC-023 D1/D6/D7/D8: undoing a visit task result and entering it again.
-- * field_visits.completed_at: written once, at the first completion; the edit
--   window counts from it (closed_at is shared with the manual close and is
--   cleared by reopen). Existing completed visits take their closed_at.
-- * Edit mode (D6): opened by the first revert, closed when the editor finishes.
-- * field_visits.edit_results (D7): separate key for the administrative editor.
-- * A visit task keeps every result it ever had: only one may be active. The
--   old UNIQUE(visit_task_id) becomes a partial unique index; the writers use
--   ON CONFLICT (visit_task_id) WHERE reverted_at IS NULL.
-- * A result entered again after a revert is logged with context result_redo.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

ALTER TABLE public.field_visits ADD COLUMN completed_at timestamptz;

-- D6/D11: each stay in edit mode is one session (who opened it by reverting,
-- who finished it). An open session (finished_at IS NULL) = edit mode.
CREATE TABLE public.field_visit_edit_sessions (
  id bigserial PRIMARY KEY,
  field_visit_id bigint NOT NULL REFERENCES public.field_visits(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT now(),
  started_by integer REFERENCES public.hr_users(id) ON DELETE SET NULL,
  finished_at timestamptz,
  finished_by integer REFERENCES public.hr_users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX uq_field_visit_open_edit_session
  ON public.field_visit_edit_sessions (field_visit_id) WHERE finished_at IS NULL;

UPDATE public.field_visits
   SET completed_at = closed_at
 WHERE status = 'completed' AND closed_at IS NOT NULL AND completed_at IS NULL;

ALTER TABLE public.visit_task_results DROP CONSTRAINT uq_visit_task_results_task;
CREATE UNIQUE INDEX uq_visit_task_results_active_task
  ON public.visit_task_results (visit_task_id)
  WHERE reverted_at IS NULL;

INSERT INTO public.permissions
  (key, module, sub_module, action, display_name, display_order, allowed_scopes)
VALUES ('field_visits.edit_results', 'field_visits', 'visits', 'edit_results',
        'التراجع عن نتائج الزيارة وإعادة إدخالها', 212, ARRAY['GLOBAL', 'BRANCH'])
ON CONFLICT (key) DO UPDATE SET allowed_scopes = EXCLUDED.allowed_scopes;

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

  IF v_open_task_id IS NOT NULL THEN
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

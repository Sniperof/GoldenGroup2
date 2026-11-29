-- DEC-027 / DEC-023: additive schema for results recorded without a visit.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.
-- This is a compatibility migration: the old UNIQUE(visit_task_id) stays until
-- all ON CONFLICT(visit_task_id) writers are converted in the correction phase.
-- Historical open_task_id backfill runs separately in bounded transactions.
-- Office routes must not be enabled by this migration alone: the cross-channel
-- transaction guard, effects journal and reversal path arrive with each slice.

ALTER TABLE public.visit_task_results
  ALTER COLUMN visit_task_id DROP NOT NULL,
  ADD COLUMN open_task_id integer,
  ADD COLUMN execution_channel varchar(20) NOT NULL DEFAULT 'field_visit',
  ADD COLUMN submission_key uuid,
  ADD COLUMN reverted_at timestamptz,
  ADD COLUMN reverted_by integer,
  ADD COLUMN revert_reason text,
  ADD COLUMN revert_operation_id bigint;

ALTER TABLE public.visit_task_results
  ADD CONSTRAINT visit_task_results_open_task_id_fkey
    FOREIGN KEY (open_task_id) REFERENCES public.open_tasks(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT visit_task_results_reverted_by_fkey
    FOREIGN KEY (reverted_by) REFERENCES public.hr_users(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT visit_task_results_channel_check
    CHECK (
      (execution_channel = 'field_visit' AND visit_task_id IS NOT NULL)
      OR
      (execution_channel IN ('office', 'customer_self')
        AND visit_task_id IS NULL AND open_task_id IS NOT NULL AND submission_key IS NOT NULL)
    ) NOT VALID,
  ADD CONSTRAINT visit_task_results_revert_check
    CHECK (
      (reverted_at IS NULL AND reverted_by IS NULL AND revert_reason IS NULL AND revert_operation_id IS NULL)
      OR
      (reverted_at IS NOT NULL AND revert_operation_id IS NOT NULL AND NULLIF(BTRIM(revert_reason), '') IS NOT NULL)
    ) NOT VALID;

CREATE UNIQUE INDEX uq_visit_task_results_submission_key
  ON public.visit_task_results (open_task_id, submission_key)
  WHERE submission_key IS NOT NULL;

CREATE INDEX idx_visit_task_results_open_task_recent
  ON public.visit_task_results (open_task_id, closed_at DESC, id DESC)
  WHERE open_task_id IS NOT NULL;

-- Existing appliers only provide visit_task_id. Resolve the stable task link
-- from that visit attempt; reject inconsistent links in new and edited rows.
CREATE OR REPLACE FUNCTION public.resolve_task_result_open_task()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_open_task_id integer;
BEGIN
  IF NEW.execution_channel = 'field_visit' THEN
    SELECT vt.source_open_task_id INTO v_open_task_id
      FROM public.visit_tasks vt WHERE vt.id = NEW.visit_task_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'visit_task % does not exist', NEW.visit_task_id;
    END IF;
    IF NEW.open_task_id IS NOT NULL AND
       NEW.open_task_id IS DISTINCT FROM v_open_task_id THEN
      RAISE EXCEPTION 'result open_task_id does not match visit_task source';
    END IF;
    NEW.open_task_id := v_open_task_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_resolve_task_result_open_task
  BEFORE INSERT OR UPDATE ON public.visit_task_results
  FOR EACH ROW EXECUTE FUNCTION public.resolve_task_result_open_task();

-- The original revision key is (visit_task_id, revision_no). Office results
-- have no visit_task_id, and a redo creates a new result on the same visit task.
-- Each result therefore owns its own append-only revision sequence.
ALTER TABLE public.visit_task_result_revisions
  ALTER COLUMN visit_task_id DROP NOT NULL,
  DROP CONSTRAINT uq_visit_task_result_revisions_no,
  ADD CONSTRAINT uq_visit_task_result_revisions_result_no
    UNIQUE (visit_task_result_id, revision_no);

-- Preserve the deferred snapshot behavior of migration 475. Legacy visit
-- results still get the same revision numbers and activity events. Office
-- results use their direct open_task_id for the activity log.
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
           WHEN v_result.execution_channel = 'office' THEN 'office_result'
           WHEN v_result.execution_channel = 'customer_self' THEN 'customer_self_result'
           ELSE 'visit_result' END
    );
  END IF;
  RETURN NULL;
END;
$$;

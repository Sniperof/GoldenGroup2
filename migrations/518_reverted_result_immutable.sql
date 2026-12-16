-- DEC-023 D5: a reverted result is never deleted and never rewritten.
-- * visit_task_results: once reverted_at is set the row stays exactly as it
--   was (the revert stamp included); it cannot be deleted. Only the stable
--   open_task_id link may still be filled in where it is missing (the
--   historical backfill), nothing else.
-- * visit_task_result_revisions: append-only already refused UPDATE; DELETE is
--   now refused too (a cascade from a deleted result included).
-- Journaled results were already undeletable (task_result_effects RESTRICT).
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

CREATE OR REPLACE FUNCTION public.protect_reverted_task_result()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.reverted_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('النتيجة #%s متراجَع عنها ولا تُحذف (DEC-023 D5)', OLD.id);
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.reverted_at IS NOT NULL AND (
       NEW.visit_task_id           IS DISTINCT FROM OLD.visit_task_id
    OR NEW.final_decision          IS DISTINCT FROM OLD.final_decision
    OR NEW.reason_code             IS DISTINCT FROM OLD.reason_code
    OR NEW.closing_notes           IS DISTINCT FROM OLD.closing_notes
    OR NEW.closed_by               IS DISTINCT FROM OLD.closed_by
    OR NEW.closed_at               IS DISTINCT FROM OLD.closed_at
    OR NEW.created_at              IS DISTINCT FROM OLD.created_at
    OR NEW.repaired_by_employee_id IS DISTINCT FROM OLD.repaired_by_employee_id
    OR NEW.execution_channel       IS DISTINCT FROM OLD.execution_channel
    OR NEW.submission_key          IS DISTINCT FROM OLD.submission_key
    OR NEW.reverted_at             IS DISTINCT FROM OLD.reverted_at
    OR NEW.reverted_by             IS DISTINCT FROM OLD.reverted_by
    OR NEW.revert_reason           IS DISTINCT FROM OLD.revert_reason
    OR NEW.revert_operation_id     IS DISTINCT FROM OLD.revert_operation_id
    OR (OLD.open_task_id IS NOT NULL AND NEW.open_task_id IS DISTINCT FROM OLD.open_task_id)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format('النتيجة #%s متراجَع عنها وتبقى كما هي — تُصحَّح بنتيجة جديدة (DEC-023 D5)', OLD.id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_reverted_task_result
  BEFORE UPDATE OR DELETE ON public.visit_task_results
  FOR EACH ROW EXECUTE FUNCTION public.protect_reverted_task_result();

CREATE TRIGGER trg_forbid_visit_task_result_revision_delete
  BEFORE DELETE ON public.visit_task_result_revisions
  FOR EACH ROW EXECUTE FUNCTION public.forbid_visit_task_result_revision_update();

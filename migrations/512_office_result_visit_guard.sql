-- DEC-027 D4 (race guard, required before a channel opens): a result recorded
-- without a visit is refused while a field attempt for the same open task is
-- under way, even if the writer bypasses the API. The API runs the same check
-- first to show a readable message; this is the last line of defence.
-- A scheduled, not-started booking is allowed: the office path detaches it in
-- the same transaction.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

CREATE OR REPLACE FUNCTION public.guard_office_result_against_visit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_visit_id bigint;
BEGIN
  IF NEW.execution_channel NOT IN ('office', 'customer_self') THEN
    RETURN NEW;
  END IF;

  SELECT fv.id INTO v_visit_id
    FROM public.visit_tasks vt
    JOIN public.field_visits fv ON fv.id = vt.field_visit_id
   WHERE vt.source_open_task_id = NEW.open_task_id
     AND vt.status <> 'cancelled'
     AND (
       fv.status IN ('in_progress', 'ended')
       OR (fv.status IN ('completed', 'closed') AND vt.status IN ('pending', 'in_progress'))
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.visit_task_results r
        WHERE r.visit_task_id = vt.id AND r.reverted_at IS NULL
     )
   LIMIT 1;

  IF v_visit_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format('المهمة قيد التنفيذ في الزيارة #%s — لا تُسجَّل نتيجتها من المكتب', v_visit_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_guard_office_result_against_visit
  BEFORE INSERT ON public.visit_task_results
  FOR EACH ROW EXECUTE FUNCTION public.guard_office_result_against_visit();

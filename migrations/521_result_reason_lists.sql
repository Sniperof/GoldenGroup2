-- DEC-023 D17 / D1 (owner decision 2026-12-02): the reason for correcting a
-- result and the reason for reverting one are chosen from two separate
-- admin-managed lists («إدارة القوائم»), before the operation, plus a note:
--   result_correction_reasons  أسباب تصحيح النتيجة
--   result_revert_reasons      أسباب التراجع عن النتيجة
-- A reason whose value is 'other' requires the note (enforced by the API).
-- The task log keeps the readable reason (label — note) and the list row id:
-- the API sets app.result_reason_id for the transaction and the trigger below
-- stamps it on the result_reverted / result_corrected rows of that transaction.
-- The starting items are suggestions; the admin edits them.
-- The migration runner owns the transaction. Do not add BEGIN/COMMIT here.

INSERT INTO public.system_lists (category, value, is_active, display_order, metadata)
SELECT v.category, v.value, TRUE, v.ord, jsonb_build_object('label', v.label)
FROM (VALUES
  ('result_correction_reasons', 'typing_error',        10, 'خطأ في الكتابة'),
  ('result_correction_reasons', 'missing_details',     20, 'تفاصيل ناقصة في الملاحظات'),
  ('result_correction_reasons', 'wrong_receiver_name', 30, 'اسم المستلم غير صحيح'),
  ('result_correction_reasons', 'wrong_reading',       40, 'قراءة فنية مُدخلة بشكل خاطئ'),
  ('result_correction_reasons', 'other',               99, 'أخرى'),

  ('result_revert_reasons',     'wrong_task',          10, 'سُجّلت على المهمة أو الزبون الخطأ'),
  ('result_revert_reasons',     'wrong_decision',      20, 'القرار المسجّل غير صحيح'),
  ('result_revert_reasons',     'wrong_amount',        30, 'المبلغ أو طريقة الدفع غير صحيحة'),
  ('result_revert_reasons',     'wrong_date',          40, 'التاريخ المسجّل غير صحيح'),
  ('result_revert_reasons',     'not_executed',        50, 'لم تُنفَّذ المهمة فعلاً'),
  ('result_revert_reasons',     'other',               99, 'أخرى')
) AS v(category, value, ord, label)
WHERE NOT EXISTS (
  SELECT 1 FROM public.system_lists sl
   WHERE sl.category = v.category AND sl.value = v.value
);

ALTER TABLE public.task_activity_log
  ADD COLUMN IF NOT EXISTS reason_id integer REFERENCES public.system_lists(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.stamp_task_activity_result_reason()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.reason_id IS NULL AND NEW.event_type IN ('result_reverted', 'result_corrected') THEN
    NEW.reason_id := NULLIF(current_setting('app.result_reason_id', true), '')::integer;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stamp_task_activity_result_reason ON public.task_activity_log;
CREATE TRIGGER trg_stamp_task_activity_result_reason
  BEFORE INSERT ON public.task_activity_log
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_task_activity_result_reason();
